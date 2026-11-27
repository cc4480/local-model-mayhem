// Tight RED->GREEN loop for the MCP health-check client.
// Run: node tests/mcp-health.test.mjs
import assert from 'node:assert/strict'
import http from 'node:http'
import { mcpHealthCheck } from '../mcp3-client.mjs'

let n = 0
const ok = (label) => { n++; console.log('PASS', label) }
const settings = (port) => ({
  mcp3Enabled: true,
  mcp3ProxyUrl: `http://127.0.0.1:${port}`,
  mcp3TokenFile: '',
  mcp3Tools: ['list_dir', 'read_file', 'read_file_range', 'search_files', 'file_info'],
})

// Case A: nothing listening -> clean, fast "no listener" (no 30s URL retry storm).
const t0 = Date.now()
const down = await mcpHealthCheck(settings(18098), 'no-file-needed', 700)
assert.equal(down.up, false)
assert.equal(down.listener, false)
assert.equal(down.port, 18098)
assert.match(down.detail, /no listener/i)
assert.ok(Date.now() - t0 < 2500, 'no-listener path must be fast')
ok(`no listener on 18098 reported cleanly in ${Date.now() - t0}ms: ${down.detail}`)

// Case B: listener speaking SSE tools/list with the required headers.
const seen = []
const server = http.createServer((req, res) => {
  seen.push({ url: req.url, accept: String(req.headers.accept || ''), ct: String(req.headers['content-type'] || '') })
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  res.end(`data: ${JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools: [
    { name: 'list_dir', description: 'list folder' },
    { name: 'read_file', description: 'read file' },
    { name: 'search_files', description: 'search' },
    { name: 'file_info', description: 'info' },
  ] } })}\n\n`)
})
await new Promise((r) => server.listen(18099, '127.0.0.1', r))
try {
  const up = await mcpHealthCheck(settings(18099), 'no-file-needed', 1500)
  assert.equal(up.up, true)
  assert.equal(up.listener, true)
  assert.equal(up.tools.length, 4)
  assert.ok(seen.length > 0)
  for (const h of seen) {
    assert.match(h.accept, /application\/json/)
    assert.match(h.accept, /text\/event-stream/)
    assert.match(h.ct, /application\/json/)
  }
  ok(`SSE tools/list answered; headers verified on ${seen.length} request(s)`)
  ok(`tools: ${up.tools.map((t) => t.name).join(', ')}`)
} finally {
  await new Promise((r) => server.close(r))
}

console.log(`${n} MCP health assertions passed`)
