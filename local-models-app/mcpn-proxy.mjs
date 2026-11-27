// mcpn-proxy: local MCP3 bridge for Local Model Mayhem.
// Listens on 127.0.0.1:8090, speaks JSON-RPC 2.0 over HTTP, and forwards
// tools/list + tools/call to the AlterEgo PC bridge on 127.0.0.1:8765.
import http from 'node:http'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

const HOST = '127.0.0.1'
const PORT = 8090
const BRIDGE_URL = process.env.PC_BRIDGE_MCP_URL || 'http://127.0.0.1:8765/mcp'
const TOKEN_FILE = join(process.env.APPDATA || '', 'pc-mcp-bridge', 'session_token')
let sessionId = null

function json(res, code, obj) {
  const body = JSON.stringify(obj)
  res.writeHead(code, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
  })
  res.end(body)
}

async function readToken() {
  const raw = JSON.parse(await readFile(TOKEN_FILE, 'utf8'))
  const first = Array.isArray(raw) ? raw[0] : raw
  const token = typeof first === 'string' ? first : first?.token
  if (!token) throw new Error('No bridge token in ' + TOKEN_FILE)
  return token
}

function parseBody(text) {
  const trimmed = text.trim()
  if (!trimmed) return null
  try { return JSON.parse(trimmed) } catch { /* SSE */ }
  const chunks = trimmed.split(/\r?\n/)
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trim())
  for (const chunk of chunks.reverse()) {
    try { return JSON.parse(chunk) } catch { /* next */ }
  }
  return null
}

async function bridgePost(payload, sid) {
  const token = await readToken()
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    Authorization: 'Bearer ' + token,
  }
  if (sid) headers['mcp-session-id'] = sid
  const res = await fetch(BRIDGE_URL, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(20000),
  })
  const text = await res.text()
  if (!res.ok) throw new Error('bridge HTTP ' + res.status + ': ' + text.slice(0, 200))
  return {
    sid: res.headers.get('mcp-session-id') || sid,
    body: parseBody(text),
  }
}

async function ensureSession() {
  if (sessionId) return
  const init = await bridgePost({
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'mcpn-proxy', version: '1.0' },
    },
  }, null)
  sessionId = init.sid
  if (!sessionId) throw new Error('bridge did not return mcp-session-id')
  await bridgePost({ jsonrpc: '2.0', method: 'notifications/initialized' }, sessionId)
}

async function bridgeCall(method, params) {
  await ensureSession()
  const id = Math.floor(Math.random() * 1_000_000) + 1
  let out
  try {
    out = await bridgePost({ jsonrpc: '2.0', id, method, params }, sessionId)
  } catch (e) {
    // A stale session is the common case after a bridge restart.
    sessionId = null
    await ensureSession()
    out = await bridgePost({ jsonrpc: '2.0', id, method, params }, sessionId)
  }
  if (!out.body) throw new Error('bridge returned no JSON-RPC body')
  if (out.body.error) {
    const err = out.body.error
    throw new Error('bridge JSON-RPC error ' + (err.code ?? '') + ': ' + (err.message ?? 'unknown'))
  }
  return out.body.result ?? out.body
}

const server = http.createServer(async (req, res) => {
  const path = new URL(req.url, 'http://x').pathname
  if (req.method === 'GET' && (path === '/health' || path === '/')) {
    return json(res, 200, { ok: true, service: 'mcpn-proxy', bridge: BRIDGE_URL, session: !!sessionId })
  }
  if (req.method !== 'POST') return json(res, 405, { error: 'POST only' })

  let raw = ''
  for await (const chunk of req) raw += chunk
  let envelope
  try { envelope = JSON.parse(raw || '{}') } catch {
    return json(res, 400, { error: 'invalid JSON' })
  }
  const method = String(envelope.method || '')
  const params = envelope.params || {}
  const id = envelope.id ?? 1
  try {
    if (method === 'notifications/initialized') {
      res.writeHead(202); return res.end()
    }
    const result = await bridgeCall(method, params)
    return json(res, 200, { jsonrpc: '2.0', id, result })
  } catch (e) {
    return json(res, 200, {
      jsonrpc: '2.0', id,
      error: { code: -32000, message: String(e?.message ?? e) },
    })
  }
})

server.listen(PORT, HOST, () => {
  console.log(`mcpn-proxy listening on http://${HOST}:${PORT} -> ${BRIDGE_URL}`)
})
