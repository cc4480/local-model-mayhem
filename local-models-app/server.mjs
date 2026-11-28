// Local Models — standalone server.
// Serves the built UI and proxies to the llama.cpp server running on this PC.
// Zero dependencies: plain Node http + child_process. Engine base is
// configurable so the same app works with the most recent llama.cpp build or
// the Loop-9B build — whichever llama-server is live on LLAMA_PORT.
//
// v4 additions:
// - settings.json beside this file (KV cache type, system brief, tool
//   toggles, max tool rounds, engine launch config) via GET/POST /api/settings
// - GET /api/engine/props      → proxy of the engine's /props
// - GET /api/bridge/health     → live health call to the AlterEgo bridge
// - GET/POST /api/engine/models* → router-mode /models passthrough (may not
//   answer in single-model mode — the UI shows that honestly)
// - POST /api/engine/restart   → explicit, user-triggered engine restart that
//   applies the KV cache type as -ctk/-ctv launch flags. Never automatic.
import http from 'node:http'
import { readFile, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { execFile, spawn } from 'node:child_process'
import { extname, join, normalize } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mcpListTools, mcpCallTool, mcpHealthCheck, portHasListener } from './mcp3-client.mjs'
import { discoverProviders, authForCloud } from './providers.mjs'

const PORT = Number(process.env.PORT || 3210)
const LLAMA_BASE = process.env.LLAMA_BASE || 'http://127.0.0.1:8080'
const BRIDGE_BASE = process.env.BRIDGE_BASE || 'http://127.0.0.1:8765'
// Flask panel is an internal API service only. The React shell owns the UI;
// /api/panel/<path> is a transparent reverse proxy to it.
const PANEL_BASE = process.env.PANEL_BASE || 'http://127.0.0.1:8770'
const ROOT = fileURLToPath(new URL('.', import.meta.url))
const DIST = join(ROOT, 'dist')
const SETTINGS_FILE = join(ROOT, 'settings.json')
const SECRETS_FILE = join(ROOT, 'secrets.json')

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
}

/* ---------------- settings ---------------- */

const KV_TYPES = ['f16', 'f8_e4m3', 'q8_0', 'q4_0']

const DEFAULT_BRIEF = [
  "You are a local assistant running on the user's own machine. Answer directly and usefully.",
  '',
  'When files are attached, you have READ-ONLY tools to inspect them — you cannot modify anything.',
  'To call a tool, end your reply with exactly one line in this form and nothing after it (your native <tool_call> format is also accepted):',
  'TOOL: read_file {"path": "src/auth.ts", "start": 0, "tokens": 10000}',
  'Rules: never invent file contents — read first, then answer from what you read, naming the files you used. If a file is not text, say you cannot read its contents.',
].join('\n')

const DEFAULT_SETTINGS = {
  kvCacheType: 'f16',
  systemBrief: DEFAULT_BRIEF,
  toolToggles: { list_files: true, read_file: true, search: true },
  maxToolRounds: 6,
  engineExe: 'C:\\Users\\One\\Desktop\\LLAMA.CPPUPGRADE_ALL\\implementation\\vendor\\llama-b12810\\llama-server.exe',
  engineModel: 'C:\\Users\\One\\Desktop\\LLAMA.CPPUPGRADE_ALL\\models\\qwen2.5-0.5b-instruct-q4_k_m.gguf',
  engineArgs: '',
  enginePort: 8080,
  engineRuntime: 'windows',
  engineProvider: 'llamacpp',
  engineWslBin: '/home/one/src/loop9b-work/master/build/bin/llama-server',
  engineBaseUrl: 'http://127.0.0.1:8081',
  engineThreads: 4,
  engineGpuLayers: 0,
  // Setup 2026-11-21 (Carlos): input slices are 10k tokens; output is uncapped
  // ("whatever it is") — 32,768 ctx = a full 10k slice + brief/history + ~20k of answer room.
  engineCtx: 32768,
  mcp3Enabled: true,
  mcp3ProxyUrl: 'http://127.0.0.1:8090',
  mcp3TokenFile: '',
  mcp3Tools: ['list_dir', 'read_file', 'read_file_range', 'search_files', 'file_info'],
  // Start commands for the two local MCP cards. Empty = nothing installed on
  // this host; the UI shows that honestly and lets the user edit the path.
  mcpProxyCmd: '',
  mcpBridgeCmd: '',
}

let settingsCache = null

async function loadSettings() {
  if (settingsCache) return settingsCache
  let saved = {}
  try {
    if (existsSync(SETTINGS_FILE)) saved = JSON.parse(await readFile(SETTINGS_FILE, 'utf8'))
  } catch {
    saved = {}
  }
  settingsCache = sanitizeSettings({ ...DEFAULT_SETTINGS, ...saved })
  return settingsCache
}

function sanitizeSettings(s, base = DEFAULT_SETTINGS) {
  const out = { ...base, toolToggles: { ...base.toolToggles } }
  if (KV_TYPES.includes(s.kvCacheType)) out.kvCacheType = s.kvCacheType
  if (typeof s.systemBrief === 'string') out.systemBrief = s.systemBrief.slice(0, 20000)
  if (s.toolToggles && typeof s.toolToggles === 'object') {
    for (const k of ['list_files', 'read_file', 'search']) {
      if (typeof s.toolToggles[k] === 'boolean') out.toolToggles[k] = s.toolToggles[k]
    }
  }
  if (Number.isFinite(s.maxToolRounds)) out.maxToolRounds = Math.min(12, Math.max(0, Math.round(s.maxToolRounds)))
  if (typeof s.engineExe === 'string' && s.engineExe) out.engineExe = s.engineExe.slice(0, 500)
  if (typeof s.engineModel === 'string' && s.engineModel) out.engineModel = s.engineModel.slice(0, 1000)
  if (typeof s.engineArgs === 'string') out.engineArgs = s.engineArgs.slice(0, 1000)
  if (['wsl', 'windows', 'ollama', 'external', 'cloud'].includes(s.engineRuntime)) out.engineRuntime = s.engineRuntime
  if (typeof s.engineProvider === 'string' && s.engineProvider) out.engineProvider = s.engineProvider.slice(0, 80)
  if (typeof s.engineWslBin === 'string' && s.engineWslBin) out.engineWslBin = s.engineWslBin.slice(0, 500)
  if (typeof s.engineBaseUrl === 'string' && s.engineBaseUrl) out.engineBaseUrl = s.engineBaseUrl.slice(0, 500).replace(/\/+$/, '')
  if (Number.isFinite(s.engineThreads)) out.engineThreads = Math.min(64, Math.max(1, Math.round(s.engineThreads)))
  if (Number.isFinite(s.engineGpuLayers)) out.engineGpuLayers = Math.min(999, Math.max(0, Math.round(s.engineGpuLayers)))
  if (Number.isFinite(s.enginePort)) out.enginePort = Math.min(65535, Math.max(1, Math.round(s.enginePort)))
  // Floor 16,384: a 10k-token input slice must always fit with room to answer.
  if (Number.isFinite(s.engineCtx)) out.engineCtx = Math.min(4194304, Math.max(16384, Math.round(s.engineCtx)))
  if (typeof s.mcp3Enabled === 'boolean') out.mcp3Enabled = s.mcp3Enabled
  if (typeof s.mcp3ProxyUrl === 'string' && s.mcp3ProxyUrl) out.mcp3ProxyUrl = s.mcp3ProxyUrl.slice(0, 500).replace(/\/+$/, '')
  if (typeof s.mcp3TokenFile === 'string') out.mcp3TokenFile = s.mcp3TokenFile.slice(0, 1000)
  if (Array.isArray(s.mcp3Tools)) out.mcp3Tools = s.mcp3Tools.filter((t) => typeof t === 'string' && t).slice(0, 50)
  for (const key of ['mcpProxyCmd', 'mcpBridgeCmd']) {
    if (typeof s[key] === 'string') out[key] = s[key].slice(0, 1000)
  }
  return out
}

async function saveSettings(next, base) {
  settingsCache = sanitizeSettings(next, base)
  await writeFile(SETTINGS_FILE, JSON.stringify(settingsCache, null, 2), 'utf8')
  return settingsCache
}

let secretsCache = null
async function loadSecrets() {
  if (secretsCache) return secretsCache
  try {
    if (existsSync(SECRETS_FILE)) secretsCache = JSON.parse(await readFile(SECRETS_FILE, 'utf8'))
  } catch { secretsCache = {} }
  if (!secretsCache || typeof secretsCache !== 'object') secretsCache = {}
  return secretsCache
}
async function setSecret(id, key) {
  const s = await loadSecrets()
  const next = { ...s }
  if (key) next[id] = key
  else delete next[id]
  secretsCache = next
  await writeFile(SECRETS_FILE, JSON.stringify(next, null, 2), 'utf8')
}

/* ---------------- helpers ---------------- */

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj)
  res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) })
  res.end(body)
}

async function readBody(req) {
  const chunks = []
  for await (const c of req) chunks.push(c)
  return Buffer.concat(chunks)
}

function execP(file, args) {
  return new Promise((resolve) => {
    execFile(file, args, { windowsHide: true, timeout: 15000 }, (err, stdout) => {
      resolve({ err, stdout: String(stdout || '') })
    })
  })
}

function splitArgs(str) {
  const out = []
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g
  let m
  while ((m = re.exec(str))) out.push(m[1] ?? m[2] ?? m[3])
  return out
}

function modelsUrl(base) {
  const b = String(base || '').replace(/\/+$/, '')
  return b.endsWith('/v1') ? b + '/models' : b + '/v1/models'
}
function chatUrl(base) {
  const b = String(base || '').replace(/\/+$/, '')
  return b.endsWith('/v1') ? b + '/chat/completions' : b + '/v1/chat/completions'
}
async function engineModelsOk(base, headers = {}) {
  try {
    const r = await fetch(modelsUrl(base), { headers, signal: AbortSignal.timeout(3000) })
    return r.ok
  } catch {
    return false
  }
}

/* ---------------- API: existing proxies ---------------- */

function engineBaseFor(s) {
  if (s.engineRuntime === 'ollama') return 'http://127.0.0.1:11434'
  if ((s.engineRuntime === 'external' || s.engineRuntime === 'cloud') && s.engineBaseUrl) return s.engineBaseUrl
  return `http://127.0.0.1:${s.enginePort}`
}

async function apiProviders(res) {
  try {
    const s = await loadSettings()
    sendJson(res, 200, await discoverProviders(s, await loadSecrets()))
  } catch (e) {
    sendJson(res, 500, { error: String(e?.message ?? e), providers: [] })
  }
}

async function apiProviderKey(req, res, id, remove = false) {
  try {
    if (remove) {
      await setSecret(id, '')
      return sendJson(res, 200, { ok: true, keyConfigured: false })
    }
    const raw = await readBody(req)
    const body = raw.length ? JSON.parse(Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw)) : {}
    const key = typeof body.key === 'string' ? body.key.trim() : ''
    if (!key) return sendJson(res, 400, { error: 'API key is empty.' })
    if (key.length > 500) return sendJson(res, 400, { error: 'API key is too long.' })
    await setSecret(id, key)
    sendJson(res, 200, { ok: true, keyConfigured: true })
  } catch {
    sendJson(res, 400, { error: 'Could not save the API key.' })
  }
}

async function apiModels(res) {
  const s = await loadSettings()
  const base = engineBaseFor(s)
  const secrets = await loadSecrets()
  const headers = s.engineRuntime === 'cloud' ? authForCloud(s.engineProvider, secrets[s.engineProvider] || '') : {}
  try {
    const r = await fetch(modelsUrl(base), { headers, signal: AbortSignal.timeout(4000) })
    if (!r.ok) throw new Error('models ' + r.status)
    const d = await r.json()
    const models = (d.data ?? []).map((m) => ({ id: m.id, engine: s.engineRuntime || 'llama.cpp', up: true }))
    sendJson(res, 200, { up: true, base, runtime: s.engineRuntime, models })
  } catch {
    sendJson(res, 200, { up: false, base, runtime: s.engineRuntime, models: [] })
  }
}

async function proxyAnthropicChat(res, body, settings, base, auth) {
  let parsed
  try { parsed = JSON.parse(Buffer.isBuffer(body) ? body.toString('utf8') : String(body)) } catch {
    return sendJson(res, 400, { error: 'invalid JSON body' })
  }
  const msgs = Array.isArray(parsed.messages) ? parsed.messages : []
  const system = msgs.filter((m) => m.role === 'system').map((m) => m.content).join('\n')
  const messages = msgs.filter((m) => m.role === 'user' || m.role === 'assistant')
    .map((m) => ({ role: m.role, content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content) }))
  try {
    const r = await fetch(String(base).replace(/\/+$/, '') + '/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01', ...auth },
      body: JSON.stringify({
        model: settings.engineModel,
        max_tokens: Number(parsed.max_tokens) || 1024,
        temperature: Number(parsed.temperature) || 0.7,
        system: system || undefined,
        messages,
        stream: true,
      }),
    })
    if (!r.ok) {
      const text = await r.text()
      return sendJson(res, r.status, { error: `Anthropic ${r.status}: ${text.slice(0, 400)}` })
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' })
    const reader = r.body?.getReader()
    if (!reader) { res.end(); return }
    const dec = new TextDecoder()
    let buf = ''
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buf += dec.decode(value, { stream: true })
      const lines = buf.split('\n'); buf = lines.pop() || ''
      for (const line of lines) {
        if (!line.startsWith('data:')) continue
        const raw = line.slice(5).trim()
        if (!raw || raw === '[DONE]') continue
        let evt; try { evt = JSON.parse(raw) } catch { continue }
        if (evt.type === 'content_block_delta' && evt.delta?.text) {
          res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: evt.delta.text } }] }) + '\n\n')
        } else if (evt.type === 'message_stop') {
          res.write('data: [DONE]\n\n')
        }
      }
    }
    res.end()
  } catch (e) {
    try { sendJson(res, 502, { error: String(e?.message ?? e) }) } catch { try { res.end() } catch { /* closed */ } }
  }
}

async function apiChat(req, res) {
  const body = await readBody(req)
  const s = await loadSettings()
  const base = engineBaseFor(s)
  const secrets = await loadSecrets()
  const auth = s.engineRuntime === 'cloud' ? authForCloud(s.engineProvider, secrets[s.engineProvider] || '') : {}
  if (s.engineRuntime === 'cloud' && s.engineProvider === 'anthropic') {
    return proxyAnthropicChat(res, body, s, base, auth)
  }
  let headersSent = false
  try {
    const r = await fetch(chatUrl(base), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...auth },
      body,
    })
    res.writeHead(r.status, {
      'Content-Type': r.headers.get('content-type') || 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    })
    headersSent = true
    if (r.body) {
      const reader = r.body.getReader()
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        res.write(Buffer.from(value))
      }
    }
    res.end()
  } catch (e) {
    const message = `Engine unreachable at ${base} (${s.engineRuntime || 'llama.cpp'}): ${String(e?.message ?? e)}`
    if (!headersSent) sendJson(res, 502, { error: message })
    else { try { res.end() } catch { /* socket already gone */ } }
  }
}

/* ---------------- API: v4 ---------------- */

async function apiSettingsGet(res) {
  sendJson(res, 200, await loadSettings())
}

async function apiSettingsPost(req, res) {
  let patch = {}
  try {
    patch = JSON.parse((await readBody(req)).toString('utf8') || '{}')
  } catch {
    return sendJson(res, 400, { error: 'invalid JSON body' })
  }
  const current = await loadSettings()
  const merged = { ...current, ...patch, toolToggles: { ...current.toolToggles, ...(patch.toolToggles ?? {}) } }
  sendJson(res, 200, await saveSettings(merged, current))
}

async function apiEngineProps(res) {
  const s = await loadSettings()
  const base = engineBaseFor(s)
  try {
    const r = await fetch(base + '/props', { signal: AbortSignal.timeout(4000) })
    if (!r.ok) throw new Error('props ' + r.status)
    const props = await r.json()
    sendJson(res, 200, { up: true, base, props })
  } catch {
    sendJson(res, 200, { up: false, base, props: null })
  }
}

function countTools(j) {
  if (!j || typeof j !== 'object') return null
  if (Array.isArray(j.tools)) return j.tools.length
  if (Array.isArray(j.result?.tools)) return j.result.tools.length
  if (Array.isArray(j.data)) return j.data.length
  return null
}

async function apiBridgeHealth(res) {
  // 1) plain health endpoint
  try {
    const r = await fetch(BRIDGE_BASE + '/health', { signal: AbortSignal.timeout(2500) })
    const text = await r.text()
    let j = null
    try {
      j = JSON.parse(text)
    } catch {
      /* non-JSON — the server still answered, so it is up */
    }
    if (j) return sendJson(res, 200, { up: true, tools: countTools(j), detail: j })
    return sendJson(res, 200, { up: true, tools: null, note: 'Bridge answered /health (non-JSON response).' })
  } catch {
    /* fall through to an MCP probe */
  }
  // 2) MCP tools/list probe — proves the MCP surface itself answers
  try {
    const r = await fetch(BRIDGE_BASE + '/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      signal: AbortSignal.timeout(2500),
    })
    const j = await r.json().catch(() => null)
    const tools = countTools(j)
    return sendJson(res, 200, {
      up: true,
      tools,
      note: tools === null ? 'Bridge responded, but the tool list was not returned (it may require auth).' : undefined,
    })
  } catch {
    return sendJson(res, 200, { up: false, tools: null })
  }
}

async function apiEngineModels(res) {
  // Router-mode model list. In single-model mode llama-server does not serve
  // /models — surface that honestly instead of inventing a list.
  const s = await loadSettings()
  const base = engineBaseFor(s)
  try {
    const r = await fetch(base + '/models', { signal: AbortSignal.timeout(4000) })
    if (!r.ok) return sendJson(res, 200, { router: false, status: r.status, models: [] })
    const d = await r.json()
    const models = (d.data ?? []).map((m) => ({ id: m.id, status: m.status?.value ?? m.status ?? 'unknown' }))
    return sendJson(res, 200, { router: true, models })
  } catch {
    return sendJson(res, 200, { router: false, status: 0, models: [] })
  }
}

async function apiEngineModelAction(req, res, action) {
  try {
    const body = await readBody(req)
    const s = await loadSettings()
    const r = await fetch(engineBaseFor(s) + '/models/' + action, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: body.length ? body : '{}',
      signal: AbortSignal.timeout(30000),
    })
    const text = await r.text()
    let j = null
    try {
      j = JSON.parse(text)
    } catch {
      /* keep raw */
    }
    return sendJson(res, 200, { ok: r.ok, status: r.status, result: j ?? text })
  } catch (e) {
    return sendJson(res, 200, { ok: false, status: 0, result: String(e?.message ?? e) })
  }
}

/* ---------------- engine restart (explicit, user-triggered only) ---------------- */

function toWslPath(value) {
  const p = String(value || '').split(String.fromCharCode(92)).join('/')
  if (p.length > 2 && p[1] === ':' && /[A-Za-z]/.test(p[0])) {
    return '/mnt/' + p[0].toLowerCase() + '/' + p.slice(3)
  }
  return p
}

async function killWslEngine(port) {
  if (process.platform !== 'win32') return
  const cmd = `fuser -k ${Number(port)}/tcp 2>/dev/null || pkill -f 'build/bin/llama-server' || true`
  await execP('wsl.exe', ['-e', 'bash', '-lc', cmd])
}

async function killPortListener(port) {
  const killed = []
  if (process.platform === 'win32') {
    const { stdout } = await execP('netstat', ['-ano', '-p', 'TCP'])
    const pids = new Set()
    for (const line of stdout.split('\n')) {
      const parts = line.trim().split(/\s+/)
      if (parts[0] === 'TCP' && parts[1]?.endsWith(':' + port) && /LISTENING/i.test(parts[3] || '')) {
        const pid = parts[parts.length - 1]
        if (/^\d+$/.test(pid)) pids.add(pid)
      }
    }
    for (const pid of pids) {
      const stopped = await execP('taskkill', ['/PID', pid, '/F'])
      if (!stopped.err) killed.push(Number(pid))
    }
  } else {
    // POSIX best effort (the production target is Windows; this keeps the
    // endpoint functional, not silent, elsewhere).
    await execP('sh', ['-c', `command -v fuser >/dev/null 2>&1 && fuser -k ${port}/tcp 2>/dev/null; true`])
  }
  return killed
}

async function apiEngineRestart(res) {
  const s = await loadSettings()
  const base = engineBaseFor(s)
  const useWsl = s.engineRuntime === 'wsl'
  try {
    await killWslEngine(s.enginePort)
    const killed = await killPortListener(s.enginePort)
    if (s.engineRuntime === 'ollama') {
      const ok = await engineModelsOk('http://127.0.0.1:11434')
      return sendJson(res, 200, ok
        ? { ok: true, runtime: 'ollama', base: 'http://127.0.0.1:11434', args: [], killed }
        : { ok: false, runtime: 'ollama', base: 'http://127.0.0.1:11434', error: 'Ollama is not answering on 127.0.0.1:11434. Start Ollama, then apply again.' })
    }
    if (s.engineRuntime === 'external') {
      const ok = await engineModelsOk(base)
      return sendJson(res, 200, ok
        ? { ok: true, runtime: 'external', base, args: [], killed }
        : { ok: false, runtime: 'external', base, error: `No OpenAI-compatible server at ${base}. Start Colibri with: coli serve --model <model-dir> --port ${(() => { try { return new URL(base).port || s.enginePort } catch { return s.enginePort } })()}.` })
    }
    if (s.engineRuntime === 'cloud') {
      const secrets = await loadSecrets()
      const key = secrets[s.engineProvider] || ''
      if (!key) return sendJson(res, 200, { ok: false, runtime: 'cloud', provider: s.engineProvider, error: 'No API key saved for this provider. Add the key in the provider card, then Apply again.' })
      const ok = await engineModelsOk(base, authForCloud(s.engineProvider, key))
      return sendJson(res, 200, ok
        ? { ok: true, runtime: 'cloud', provider: s.engineProvider, base, args: [], killed }
        : { ok: false, runtime: 'cloud', provider: s.engineProvider, base, error: `Provider ${s.engineProvider} did not answer at ${base}. Check the key, base URL, or network.` })
    }
  const model = useWsl ? toWslPath(s.engineModel) : s.engineModel
  const args = ['-m', model, '--host', '127.0.0.1', '--port', String(s.enginePort), '-c', String(s.engineCtx)]
  if (Number.isFinite(s.engineThreads)) args.push('-t', String(s.engineThreads))
  if (Number.isFinite(s.engineGpuLayers)) args.push('-ngl', String(s.engineGpuLayers))
  if (s.kvCacheType !== 'f16') args.push('-ctk', s.kvCacheType, '-ctv', s.kvCacheType)
  if (s.engineArgs.trim()) args.push(...splitArgs(s.engineArgs))

    // Wait until the old engine stops answering (max ~15 s).
    for (let i = 0; i < 15 && (await engineModelsOk(base)); i++) {
      await new Promise((r) => setTimeout(r, 1000))
    }
    if (await engineModelsOk(base)) {
      return sendJson(res, 200, {
        ok: false,
        kvCacheType: s.kvCacheType,
        error: `The old engine on port ${s.enginePort} is still answering after a stop attempt — restart aborted, nothing was launched.`,
        killed,
      })
    }

    const launchExe = useWsl ? 'wsl.exe' : s.engineExe
    const launchArgs = useWsl ? ['-e', s.engineWslBin, ...args] : args
    const child = spawn(launchExe, launchArgs, { detached: true, stdio: 'ignore', windowsHide: true })
    const spawnError = await new Promise((resolve) => {
      child.once('error', (e) => resolve(e))
      setTimeout(() => resolve(null), 1500)
    })
    if (spawnError) {
      return sendJson(res, 200, {
        ok: false,
        kvCacheType: s.kvCacheType,
        error: `Could not launch the engine (${launchExe}): ${spawnError.message}`,
        killed,
      })
    }
    child.unref()
    const pid = child.pid

    // Poll until the new engine answers (model load can take a while).
    for (let i = 0; i < 180; i++) {
      await new Promise((r) => setTimeout(r, 2000))
      if (await engineModelsOk(base)) {
        return sendJson(res, 200, { ok: true, kvCacheType: s.kvCacheType, runtime: s.engineRuntime, pid, args, killed })
      }
    }
    return sendJson(res, 200, {
      ok: false,
      kvCacheType: s.kvCacheType,
      runtime: s.engineRuntime,
      pid,
      args,
      killed,
      error: 'The engine was launched but did not answer within ~120 s. It may still be loading, or it may have failed to start — check the engine on the PC.',
    })
  } catch (e) {
    return sendJson(res, 200, { ok: false, kvCacheType: s.kvCacheType, error: String(e?.message ?? e) })
  }
}

/* ---------------- API: MCP3 proxy (app server → mcpn-proxy → AlterEgo) ---------------- */

async function apiMcpStatus(res) {
  const s = await loadSettings()
  if (!s.mcp3Enabled) {
    return sendJson(res, 200, {
      enabled: false, proxyUp: false, listener: false, tools: null, toolNames: [],
      detail: 'MCP3 is disabled in settings.', proxyUrl: s.mcp3ProxyUrl,
    })
  }
  const h = await mcpHealthCheck(s, SETTINGS_FILE, 4000)
  const toolNames = h.tools.map((t) => t.name).filter((name) => s.mcp3Tools.includes(name))
  return sendJson(res, 200, {
    enabled: true,
    proxyUp: h.up,
    listener: h.listener,
    port: h.port,
    tools: h.up ? toolNames.length : null,
    toolNames: h.up ? toolNames : [],
    detail: h.detail,
    proxyUrl: s.mcp3ProxyUrl,
    commandConfigured: !!s.mcpProxyCmd,
  })
}

async function apiMcpTools(res) {
  const s = await loadSettings()
  if (!s.mcp3Enabled) return sendJson(res, 200, { tools: [], error: 'MCP3 is disabled in settings.' })
  const h = await mcpHealthCheck(s, SETTINGS_FILE, 6000)
  if (!h.up) return sendJson(res, 200, { tools: [], error: h.detail })
  return sendJson(res, 200, {
    tools: h.tools.filter((t) => s.mcp3Tools.includes(t.name)).map((t) => ({ name: t.name, description: t.description })),
  })
}

/* ---------------- MCP bridge/proxy process control (local only) ---------------- */

// PIDs of children started by this server, keyed by target. Listener-based
// fallback covers processes the user started outside the app.
const mcpChildren = new Map()

function mcpTargetConfig(s, target) {
  if (target === 'bridge') {
    return { port: Number(new URL(BRIDGE_BASE).port || 8765), command: s.mcpBridgeCmd, label: 'AlterEgo bridge' }
  }
  let port = 8090
  try { port = Number(new URL(s.mcp3ProxyUrl).port || 80) } catch { /* keep 8090 */ }
  return { port, command: s.mcpProxyCmd, label: 'mcpn-proxy' }
}

async function resolveCommand(command) {
  const first = splitArgs(command)[0] ?? ''
  if (!first) return null
  if (first.includes('/') || first.includes('\\')) {
    for (const candidate of [first, first + '.exe', first + '.cmd', first + '.bat']) {
      if (existsSync(candidate)) return candidate
    }
    return null
  }
  const finder = process.platform === 'win32' ? 'where' : 'which'
  const { err, stdout } = await execP(finder, [first])
  if (err && !stdout.trim()) return null
  const lines = stdout.split(String.fromCharCode(10))
  return lines.map((l) => l.trim()).find(Boolean) ?? null
}

async function stopMcpTarget(res, target) {
  const s = await loadSettings()
  const cfg = mcpTargetConfig(s, target)
  if (cfg.port === PORT) {
    return sendJson(res, 200, { ok: false, error: `Refusing to stop the app server's own port ${PORT}.`, target, ...cfg, command: undefined })
  }
  const killed = await killPortListener(cfg.port)
  let childPid = mcpChildren.get(target)
  if (childPid && !killed.includes(childPid)) {
    const stopped = await execP('taskkill', ['/PID', String(childPid), '/F', '/T'])
    if (!stopped.err) killed.push(childPid)
  }
  mcpChildren.delete(target)
  await new Promise((r) => setTimeout(r, 300))
  const listener = await portHasListener('127.0.0.1', cfg.port, 500)
  return sendJson(res, 200, {
    ok: !listener, target, port: cfg.port, listener, killed,
    detail: listener ? `${cfg.label}: port ${cfg.port} still has a listener.` : `${cfg.label}: no listener on ${cfg.port}.`,
  })
}

async function startMcpTarget(res, target) {
  const s = await loadSettings()
  const cfg = mcpTargetConfig(s, target)
  if (cfg.port === PORT) {
    return sendJson(res, 200, { ok: false, error: `Refusing to launch on the app server's own port ${PORT}.`, target, port: cfg.port })
  }
  if (!cfg.command) {
    return sendJson(res, 200, {
      ok: false, target, port: cfg.port,
      error: `No start command configured for ${cfg.label}. Set ${target === 'bridge' ? 'mcpBridgeCmd' : 'mcpProxyCmd'} in Settings (full path to the local executable or script). Nothing was launched.`,
    })
  }
  const exe = await resolveCommand(cfg.command)
  if (!exe) {
    return sendJson(res, 200, {
      ok: false, target, port: cfg.port,
      error: `${cfg.label} start command was not found on this host: ${cfg.command}. Edit the command path in Settings.`,
    })
  }
  // "Restart" is the same call: clear the old listener before launching.
  const killed = await killPortListener(cfg.port)
  mcpChildren.delete(target)
  const args = splitArgs(cfg.command).slice(1)
  // Windows cannot spawn .bat/.cmd directly (EINVAL); run them through cmd.exe.
  let spawnExe = exe
  let spawnArgs = args
  if (process.platform === 'win32' && /\.(bat|cmd)$/i.test(exe)) {
    spawnExe = process.env.ComSpec || 'C:\\Windows\\System32\\cmd.exe'
    spawnArgs = ['/d', '/s', '/c', `"${exe}"`, ...args]
  }
  let child
  try {
    child = spawn(spawnExe, spawnArgs, { detached: true, stdio: 'ignore', windowsHide: true, cwd: ROOT })
  } catch (e) {
    return sendJson(res, 200, { ok: false, target, port: cfg.port, killed, error: `Could not launch ${exe}: ${e?.message ?? e}` })
  }
  const spawnError = await new Promise((resolve) => {
    child.once('error', resolve)
    setTimeout(() => resolve(null), 1200)
  })
  if (spawnError) {
    return sendJson(res, 200, { ok: false, target, port: cfg.port, killed, error: `Could not launch ${exe}: ${spawnError.message}` })
  }
  const pid = child.pid
  mcpChildren.set(target, pid)
  child.unref()
  let listener = false
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 300))
    if (await portHasListener('127.0.0.1', cfg.port, 400)) { listener = true; break }
  }
  return sendJson(res, 200, {
    ok: listener, target, port: cfg.port, pid, killed, listener, exe,
    detail: listener
      ? `${cfg.label} started (pid ${pid}) and is listening on ${cfg.port}.`
      : `Launched ${cfg.label} (pid ${pid}), but no listener appeared on ${cfg.port} within ~6 s. Check its logs.`,
  })
}

async function apiMcpControl(req, res, action) {
  let body = {}
  try {
    body = JSON.parse((await readBody(req)).toString('utf8') || '{}')
  } catch { /* empty body is fine */ }
  const target = body.target === 'bridge' ? 'bridge' : 'proxy'
  return action === 'stop' ? stopMcpTarget(res, target) : startMcpTarget(res, target)
}

async function apiMcpCall(req, res) {
  let body = {}
  try {
    body = JSON.parse((await readBody(req)).toString('utf8') || '{}')
  } catch {
    return sendJson(res, 400, { ok: false, result: 'invalid JSON body', truncated: false, isError: true, receipt: null })
  }
  const s = await loadSettings()
  const name = typeof body.name === 'string' ? body.name : ''
  if (!s.mcp3Enabled) {
    return sendJson(res, 200, { ok: false, result: 'MCP3 is disabled in settings.', truncated: false, isError: true, receipt: null })
  }
  // Fail-closed: only the enabled tool set may be called through the proxy.
  if (!s.mcp3Tools.includes(name)) {
    return sendJson(res, 403, {
      ok: false,
      result: `Tool "${name}" is not in the enabled MCP3 tool set.`,
      truncated: false,
      isError: true,
      receipt: null,
    })
  }
  try {
    const { text, isError, receipt } = await mcpCallTool(s, SETTINGS_FILE, name, body.args ?? {})
    let result = text
    let truncated = false
    if (result.length > 40000) {
      result =
        result.slice(0, 40000) +
        `\n\n[Truncated: the tool result was ${text.length} characters; the app caps tool results at 40,000 characters (~10,000 tokens). Ask for a smaller slice — e.g. read_file_range or a narrower search.]`
      truncated = true
    }
    return sendJson(res, 200, { ok: !isError, result, truncated, isError, receipt })
  } catch (e) {
    return sendJson(res, 200, { ok: false, result: String(e?.message ?? e), truncated: false, isError: true, receipt: null })
  }
}

/* ---------------- proxy: Flask panel internal API ---------------- */

// GET / POST / DELETE pass through with their status, content-type and body.
// text/event-stream is relayed chunk by chunk so job logs stream live.
async function proxyPanel(req, res) {
  const method = req.method || 'GET'
  if (!['GET', 'POST', 'DELETE'].includes(method)) {
    return sendJson(res, 405, { error: 'panel proxy supports GET, POST and DELETE only' })
  }
  const url = new URL(req.url, 'http://x')
  const path = url.pathname.replace(/^\/api\/panel/, '') || '/'
  const target = PANEL_BASE.replace(/\/+$/, '') + path + url.search
  const headers = { accept: req.headers.accept || 'application/json' }
  if (req.headers['content-type']) headers['content-type'] = req.headers['content-type']
  const init = { method, headers }
  if (method !== 'GET') {
    const body = await readBody(req)
    if (body.length) init.body = body
  }
  let upstream
  try {
    upstream = await fetch(target, { ...init, signal: AbortSignal.timeout(120000) })
  } catch (e) {
    return sendJson(res, 502, {
      error: `Panel service is not reachable at ${PANEL_BASE} (${e?.message ?? e}). It is an internal API service; the app keeps working.`,
    })
  }
  const ct = upstream.headers.get('content-type') || 'application/octet-stream'
  res.writeHead(upstream.status, { 'content-type': ct, 'cache-control': 'no-cache, no-store' })
  if (!upstream.body || upstream.status === 204) return res.end()
  try {
    if (/text\/event-stream/i.test(ct)) {
      const reader = upstream.body.getReader()
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (!res.write(Buffer.from(value))) {
          await reader.cancel().catch(() => {})
          break
        }
      }
      return res.end()
    }
    res.end(Buffer.from(await upstream.arrayBuffer()))
  } catch (e) {
    if (!res.writableEnded) res.end()
    console.error('panel proxy stream error:', e?.message ?? e)
  }
}

/* ---------------- static ---------------- */

async function staticFile(req, res) {
  let path = decodeURIComponent(new URL(req.url, 'http://x').pathname)
  if (path === '/') path = '/index.html'
  const file = normalize(join(DIST, path))
  if (!file.startsWith(DIST)) {
    res.writeHead(403)
    return res.end('forbidden')
  }
  try {
    const data = await readFile(file)
    res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream' })
    res.end(data)
  } catch {
    // SPA fallback
    try {
      const data = await readFile(join(DIST, 'index.html'))
      res.writeHead(200, { 'Content-Type': MIME['.html'] })
      res.end(data)
    } catch {
      res.writeHead(404)
      res.end('not found — run npm run build first')
    }
  }
}

http
  .createServer((req, res) => {
    const path = new URL(req.url, 'http://x').pathname
    if (path === '/api/panel' || path.startsWith('/api/panel/')) return proxyPanel(req, res)
    if (path === '/api/models') return apiModels(res)
    const providerKey = /^\/api\/providers\/([a-z0-9_-]+)\/key$/.exec(path)
    if (providerKey && req.method === 'POST') return apiProviderKey(req, res, providerKey[1])
    if (providerKey && req.method === 'DELETE') return apiProviderKey(req, res, providerKey[1], true)
    if (path === '/api/providers') return apiProviders(res)
    if (path === '/api/chat' && req.method === 'POST') return apiChat(req, res)
    if (path === '/api/settings' && req.method === 'GET') return apiSettingsGet(res)
    if (path === '/api/settings' && req.method === 'POST') return apiSettingsPost(req, res)
    if (path === '/api/engine/props') return apiEngineProps(res)
    if (path === '/api/bridge/health') return apiBridgeHealth(res)
    if (path === '/api/engine/models') return apiEngineModels(res)
    if (path === '/api/engine/models/load' && req.method === 'POST') return apiEngineModelAction(req, res, 'load')
    if (path === '/api/engine/models/unload' && req.method === 'POST') return apiEngineModelAction(req, res, 'unload')
    if (path === '/api/engine/restart' && req.method === 'POST') return apiEngineRestart(res)
    if (path === '/api/mcp/status') return apiMcpStatus(res)
    if (path === '/api/mcp/tools') return apiMcpTools(res)
    if (path === '/api/mcp/start' && req.method === 'POST') return apiMcpControl(req, res, 'start')
    if (path === '/api/mcp/stop' && req.method === 'POST') return apiMcpControl(req, res, 'stop')
    if (path === '/api/mcp/call' && req.method === 'POST') return apiMcpCall(req, res)
    return staticFile(req, res)
  })
  .listen(PORT, '127.0.0.1', () => {
    console.log(`Local Models app: http://127.0.0.1:${PORT}  (engine: ${LLAMA_BASE})`)
  })
