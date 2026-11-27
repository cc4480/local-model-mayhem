// MCP3 client: app server -> mcpn-proxy.
// Terri-fail protocol adapter: JSON-RPC 2.0 over HTTP JSON or SSE, with a
// conservative set of endpoint shapes used by mcpn-proxy builds. All settings
// (URL, token, enabled tool names) stay on the server; nothing is sent to the browser.
import { readFile } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import net from 'node:net'

async function proxyToken(s, settingsFile) {
  if (!s.mcp3TokenFile) return ''
  const path = isAbsolute(s.mcp3TokenFile) ? s.mcp3TokenFile : join(dirname(settingsFile), s.mcp3TokenFile)
  try {
    return (await readFile(path, 'utf8')).trim()
  } catch {
    return ''
  }
}

async function readBody(res) {
  const text = await res.text()
  const trimmed = text.trim()
  if (!trimmed) return null
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return JSON.parse(trimmed)
    } catch {
      /* fall through to SSE parsing */
    }
  }
  // text/event-stream: the JSON-RPC envelope is in one or more `data:` lines.
  const chunks = []
  for (const line of trimmed.split(/\r?\n/)) {
    if (line.startsWith('data:')) chunks.push(line.slice(5).trim())
  }
  if (!chunks.length) return null
  for (const chunk of chunks.reverse()) {
    try {
      return JSON.parse(chunk)
    } catch {
      /* try the previous event */
    }
  }
  return null
}

function unwrap(payload) {
  const obj = Array.isArray(payload) ? payload.find((x) => x && x.result) : payload
  if (!obj || typeof obj !== 'object') return null
  if (obj.error) {
    const e = obj.error
    throw new Error(`proxy JSON-RPC error ${e?.code ?? ''}: ${e?.message ?? 'unknown'}`)
  }
  return obj.result ?? obj
}

async function post(url, payload, headers, timeout) {
  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeout),
  })
  if (!res.ok) {
    await res.body?.cancel().catch(() => {})
    throw new Error(`HTTP ${res.status}`)
  }
  return readBody(res)
}

/** Call one MCP method on the proxy. Returns the JSON-RPC result object. */
async function rpc(s, settingsFile, method, params, timeout = 8000) {
  const base = String(s.mcp3ProxyUrl || '').replace(/\/+$/, '')
  if (!base) throw new Error('MCP3 proxy URL is empty in settings.')
  const token = await proxyToken(s, settingsFile)
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  }
  if (token) {
    headers.authorization = `Bearer ${token}`
    headers['x-mcp-token'] = token
  }
  const id = Math.floor(Math.random() * 1_000_000) + 1
  const envelope = { jsonrpc: '2.0', id, method, params }
  const plain = { method, params }
  const urls = [`${base}/mcp`, `${base}/messages`, base, `${base}/${method}`]
  const failures = []
  for (const url of urls) {
    for (const payload of [envelope, plain]) {
      try {
        const data = await post(url, payload, headers, timeout)
        const result = unwrap(data)
        if (result !== null) return result
        failures.push(`${new URL(url).pathname || '/'} returned no JSON-RPC result`)
      } catch (e) {
        failures.push(`${new URL(url).pathname || '/'}: ${e?.message ?? e}`)
      }
    }
  }
  throw new Error(`mcpn-proxy did not answer ${method} (${failures.slice(0, 2).join('; ')})`)
}

/** True when a TCP listener accepts connections on host:port (fast, timeout-capped). */
export function portHasListener(host, port, timeout = 700) {
  return new Promise((resolve) => {
    if (!port || !Number.isFinite(Number(port))) return resolve(false)
    let done = false
    const finish = (v) => { if (!done) { done = true; socket.destroy(); resolve(v) } }
    const socket = net.createConnection({ host, port: Number(port) })
    socket.setTimeout(timeout)
    socket.once('connect', () => finish(true))
    socket.once('timeout', () => finish(false))
    socket.once('error', () => finish(false))
  })
}

/**
 * Health check for the MCP3 proxy. Checks the TCP listener FIRST so a
 * connection-refused is reported as "no listener" instead of a long chain of
 * 8 failed URL/payload guesses. When a listener exists, tools/list is sent
 * with Accept: application/json, text/event-stream and Content-Type:
 * application/json (see rpc()).
 */
export async function mcpHealthCheck(s, settingsFile, timeout = 3000) {
  const base = String(s?.mcp3ProxyUrl || '').replace(/\/+$/, '')
  let url
  try { url = new URL(base) } catch { return { up: false, listener: false, port: null, tools: [], detail: 'MCP3 proxy URL is empty or invalid in settings.' } }
  const host = url.hostname || '127.0.0.1'
  const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80))
  if (!await portHasListener(host, port)) {
    return {
      up: false, listener: false, port, tools: [],
      detail: `no listener on ${host}:${port} — mcpn-proxy is not running on this host`,
    }
  }
  try {
    const tools = await mcpListTools(s, settingsFile, timeout)
    return {
      up: true, listener: true, port, tools,
      detail: `mcpn-proxy at ${host}:${port} answered tools/list (${tools.length} upstream tools).`,
    }
  } catch (e) {
    const msg = String(e?.message ?? e)
    return {
      up: false, listener: true, port, tools: [],
      detail: `listener on ${host}:${port}, but tools/list failed: ${msg.slice(0, 220)}`,
    }
  }
}

/** Return the upstream tool descriptors (possibly more than the enabled set). */
export async function mcpListTools(s, settingsFile, timeout = 8000) {
  const result = await rpc(s, settingsFile, 'tools/list', {}, timeout)
  if (!result || !Array.isArray(result.tools)) {
    throw new Error('mcpn-proxy tools/list returned no tool list.')
  }
  return result.tools.map((t) => ({
    name: String(t?.name ?? ''),
    description: String(t?.description ?? ''),
  })).filter((t) => t.name)
}

/** Call an enabled tool; fail closed is enforced by server.mjs before this runs. */
export async function mcpCallTool(s, settingsFile, name, args) {
  const result = await rpc(s, settingsFile, 'tools/call', { name, arguments: args ?? {} }, 20000)
  const content = Array.isArray(result?.content) ? result.content : []
  const text = content
    .map((c) => (typeof c?.text === 'string' ? c.text : typeof c === 'string' ? c : ''))
    .filter(Boolean)
    .join('\n')
  return {
    text: text || (typeof result?.text === 'string' ? result.text : JSON.stringify(result ?? null, null, 2)),
    isError: result?.isError === true,
    receipt: result?.receipt ?? result?._meta ?? null,
  }
}
