// Tight RED->GREEN loop for the form/state helpers used by the React UI.
// Run: node tests/logic.test.mjs
import assert from 'node:assert/strict'
import {
  sanitizeOllamaModel,
  ollamaModelError,
  isOllamaDaemonError,
  ollamaStatusText,
  validateRepoId,
  validateHfFilename,
  hfFormError,
  normalizeLocalDir,
  jobBadge,
  isTerminalStatus,
} from '../app-utils.ts'

let n = 0
const ok = (label) => { n++; console.log('PASS', label) }

assert.equal(sanitizeOllamaModel('ollama pull qwen2.5'), 'qwen2.5')
ok('ollama pull qwen2.5 -> qwen2.5')
assert.equal(sanitizeOllamaModel('ollama pull ollama pull qwen'), 'qwen')
ok('double-prefixed input collapses to qwen (no double prefix)')
assert.equal(sanitizeOllamaModel('  OLLAMA   PULL  llama3.2:latest  '), 'llama3.2:latest')
ok('case/whitespace tolerant, tag preserved')
assert.equal(sanitizeOllamaModel('qwen2.5'), 'qwen2.5')
ok('plain model unchanged')
assert.equal(ollamaModelError('ollama pull qwen2.5'), null)
assert.match(ollamaModelError('a/b'), /letters, numbers/i)
assert.match(ollamaModelError(''), /enter a model/i)
ok('ollama validation rejects spaces/paths, accepts tag')

assert.equal(isOllamaDaemonError('TimeoutError: fetch failed'), true)
assert.equal(isOllamaDaemonError('ECONNREFUSED'), true)
assert.equal(ollamaStatusText({ up: false, status: 'timeout', detail: 'TimeoutError' }), 'Ollama daemon not running on 127.0.0.1:11434')
assert.equal(ollamaStatusText({ up: true, status: 'ok' }), '')
ok('daemon timeout gives clear status, not raw TimeoutError')

assert.equal(validateRepoId('Qwen/Qwen3.5-0.5B-Instruct-GGUF'), true)
assert.equal(validateRepoId('bad repo/id'), false)
assert.equal(validateRepoId('single'), false)
assert.equal(validateRepoId('../evil/name'), false)
assert.equal(validateHfFilename('Qwen3.5-Q4_K_M.gguf'), true)
assert.equal(validateHfFilename('weights.safetensors'), true)
assert.equal(validateHfFilename('weights.bin'), false)
assert.equal(validateHfFilename(''), false)
assert.match(hfFormError('bad repo/id', 'x.gguf'), /repo id/i)
assert.match(hfFormError('user/repo', 'x.bin'), /gguf|safetensors/i)
assert.equal(hfFormError('user/repo', 'x.gguf'), null)
assert.equal(normalizeLocalDir('   '), 'C:/Users/One/.local/models')
assert.equal(normalizeLocalDir(' D:/models '), 'D:/models')
ok('HF repo/filename/dir validation')

assert.equal(jobBadge({ status: 'failed', error: 'boom' }), 'failed')
assert.equal(jobBadge({ status: 'running', error: 'boom' }), 'running')
assert.equal(jobBadge({ status: 'error' }), 'failed')
assert.equal(jobBadge({ status: 'done' }), 'done')
assert.equal(isTerminalStatus('failed'), true)
assert.equal(isTerminalStatus('done'), true)
assert.equal(isTerminalStatus('running'), false)
ok('one badge per job, terminal detection')

console.log(`${n} logic assertions passed`)
