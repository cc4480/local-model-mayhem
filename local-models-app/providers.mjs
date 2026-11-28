import { existsSync } from 'node:fs'

const PANEL_BASE = process.env.PANEL_BASE || 'http://127.0.0.1:8770'

const CLOUD_PROVIDERS = [
  { id: 'openai', name: 'ChatGPT / OpenAI', base: 'https://api.openai.com/v1', auth: 'bearer', keyEnv: 'OPENAI_API_KEY' },
  { id: 'anthropic', name: 'Claude / Anthropic', base: 'https://api.anthropic.com/v1', auth: 'anthropic', keyEnv: 'ANTHROPIC_API_KEY' },
  { id: 'deepseek', name: 'DeepSeek', base: 'https://api.deepseek.com/v1', auth: 'bearer', keyEnv: 'DEEPSEEK_API_KEY' },
  { id: 'qwen', name: 'Qwen / DashScope', base: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1', auth: 'bearer', keyEnv: 'DASHSCOPE_API_KEY' },
  { id: 'grok', name: 'Grok / xAI', base: 'https://api.x.ai/v1', auth: 'bearer', keyEnv: 'XAI_API_KEY' },
  { id: 'mistral', name: 'Mistral', base: 'https://api.mistral.ai/v1', auth: 'bearer', keyEnv: 'MISTRAL_API_KEY' },
  { id: 'minimax', name: 'MiniMax', base: 'https://api.minimax.io/v1', auth: 'bearer', keyEnv: 'MINIMAX_API_KEY' },
  { id: 'kimi', name: 'Kimi / Moonshot', base: 'https://api.moonshot.ai/v1', auth: 'bearer', keyEnv: 'MOONSHOT_API_KEY' },
]

function timeout(ms = 4000) {
  return AbortSignal.timeout(ms)
}

async function getJson(url, opts = {}, ms = 4000) {
  const r = await fetch(url, { ...opts, signal: timeout(ms) })
  const text = await r.text()
  let data = null
  try { data = JSON.parse(text) } catch { /* non-JSON */ }
  return { ok: r.ok, status: r.status, data, text: text.slice(0, 300) }
}

function normPath(p) {
  return String(p || '').split(String.fromCharCode(92)).join('/').toLowerCase()
}

function archOf(m) {
  return String(m?.metadata?.architecture || '').toLowerCase()
}

function localModel(m, providerId, runtime) {
  return {
    id: m.path,
    name: m.name || String(m.path).split(/[\\/]/).pop(),
    path: m.path,
    size: m.size,
    metadata: m.metadata || {},
    provider: providerId,
    runtime,
  }
}

async function panelModels() {
  try {
    const r = await getJson(PANEL_BASE + '/api/models', {}, 5000)
    if (!r.ok || !r.data) return { local: [], ollama: [], error: `panel ${r.status || 'offline'}` }
    return r.data
  } catch (e) {
    return { local: [], ollama: [], error: String(e?.message ?? e) }
  }
}

async function panelCatalog() {
  const d = await panelModels()
  const gguf = (d.local || []).filter((m) => String(m.path || '').toLowerCase().endsWith('.gguf'))
    .filter((m) => !/(mmproj|vocab|tokenizer)/i.test(String(m.name || '')))
  return { gguf, error: d.error || null }
}

async function engineStatus(base) {
  try {
    const r = await getJson(base + '/v1/models', {}, 2500)
    return { up: r.ok, status: r.status, models: r.data?.data || [] }
  } catch {
    return { up: false, status: 0, models: [] }
  }
}

async function ollamaModels() {
  try {
    const r = await getJson('http://127.0.0.1:11434/api/tags', {}, 3000)
    if (!r.ok) return { up: false, status: r.status, models: [], detail: `HTTP ${r.status}` }
    const models = (r.data?.models || []).map((m) => ({
      id: m.name,
      name: m.name,
      path: m.name,
      size: m.size ? `${(m.size / 1e9).toFixed(2)} GB` : undefined,
      metadata: {
        architecture: m.details?.families?.[0] || m.details?.family,
        quant: m.details?.quantization_level,
        context_length: m.details?.context_length,
        experts: 0,
        parameter_size: m.details?.parameter_size,
        mtp_layers: 0,
      },
      provider: 'ollama',
      runtime: 'ollama',
    }))
    return { up: true, status: 200, models, detail: `${models.length} model${models.length === 1 ? '' : 's'}` }
  } catch (e) {
    return { up: false, status: 0, models: [], detail: String(e?.message ?? e) }
  }
}

async function externalModels(settings) {
  const base = String(settings.engineBaseUrl || 'http://127.0.0.1:8081').replace(/\/+$/, '')
  try {
    const modelsUrl = base.endsWith('/v1') ? base + '/models' : base + '/v1/models'
    const r = await getJson(modelsUrl, {}, 3000)
    if (!r.ok) return { base, up: false, status: r.status, models: [], detail: `HTTP ${r.status} — start the server or fix the base URL` }
    const models = (r.data?.data || []).map((m) => ({
      id: m.id, name: m.id, path: m.id, provider: 'external', runtime: 'external',
      metadata: { architecture: 'external' },
    }))
    return { base, up: true, status: 200, models, detail: `${models.length} model${models.length === 1 ? '' : 's'}` }
  } catch (e) {
    return { base, up: false, status: 0, models: [], detail: String(e?.message ?? e) }
  }
}

function authHeaders(provider, key) {
  if (!key) return {}
  if (provider.auth === 'anthropic') return { 'x-api-key': key, 'anthropic-version': '2023-06-01' }
  return { Authorization: `Bearer ${key}` }
}

async function cloudModels(provider, key) {
  if (!key) {
    return {
      up: false, status: 'needs-key', models: [],
      detail: `Enter an API key (or set ${provider.keyEnv}) to discover models.`,
    }
  }
  try {
    const r = await getJson(provider.base + '/models', { headers: authHeaders(provider, key) }, 6000)
    if (!r.ok) {
      return { up: false, status: r.status === 401 || r.status === 403 ? 'auth-error' : 'offline', models: [], detail: `HTTP ${r.status}` }
    }
    const raw = r.data?.data || r.data?.models || []
    const models = raw.map((m) => ({
      id: m.id || m.name,
      name: m.display_name || m.id || m.name,
      path: m.id || m.name,
      size: undefined,
      metadata: { architecture: 'cloud', quant: undefined },
      provider: provider.id,
      runtime: 'cloud',
    })).filter((m) => m.id)
    return { up: true, status: 'online', models, detail: `${models.length} model${models.length === 1 ? '' : 's'}` }
  } catch (e) {
    return { up: false, status: 'offline', models: [], detail: String(e?.message ?? e) }
  }
}

export async function discoverProviders(settings, keys = {}) {
  const catalog = await panelCatalog()
  const engineBase = `http://127.0.0.1:${settings.enginePort || 8080}`
  const [engine, ollama, external] = await Promise.all([
    engineStatus(engineBase),
    ollamaModels(),
    externalModels(settings),
  ])

  const loopModels = catalog.gguf.filter((m) => archOf(m) === 'loop9b')
  const denseModels = catalog.gguf.filter((m) => archOf(m) !== 'loop9b')
  const cloudResults = await Promise.all(CLOUD_PROVIDERS.map(async (p) => {
    const key = keys[p.id] || process.env[p.keyEnv] || ''
    const result = await cloudModels(p, key)
    return { provider: p, keyConfigured: !!key, result }
  }))

  const localProviders = [
    {
      id: 'llamacpp',
      name: 'llama.cpp',
      runtime: 'windows',
      kind: 'local',
      description: 'Dense and MoE GGUF models on this PC.',
      base: engineBase,
      available: engine.up,
      status: engine.up ? 'online' : 'offline',
      detail: catalog.error || (engine.up ? `engine on ${settings.enginePort}` : 'engine not answering'),
      models: denseModels.map((m) => localModel(m, 'llamacpp', 'windows')),
      capabilities: ['chat', 'models', 'restart', 'gguf', 'moe', 'kv-cache'],
    },
    {
      id: 'loop9b',
      name: 'Loop-9B',
      runtime: 'wsl',
      kind: 'local',
      description: 'Sensenova Loop GGUFs through the patched WSL llama.cpp build.',
      base: engineBase,
      available: loopModels.length > 0,
      status: engine.up && settings.engineRuntime === 'wsl' ? 'online' : loopModels.length ? 'ready' : 'missing',
      detail: loopModels.length ? `${loopModels.length} Loop-9B GGUF${loopModels.length === 1 ? '' : 's'} found` : 'No Loop-9B GGUF in the library',
      models: loopModels.map((m) => localModel(m, 'loop9b', 'wsl')),
      capabilities: ['chat', 'models', 'restart', 'gguf', 'loop', 'mtp', 'wsl'],
      wslBin: settings.engineWslBin,
    },
    {
      id: 'ollama',
      name: 'Ollama',
      runtime: 'ollama',
      kind: 'local',
      description: 'Ollama tags through the OpenAI-compatible endpoint on 11434.',
      base: 'http://127.0.0.1:11434',
      available: ollama.up,
      status: ollama.up ? 'online' : 'offline',
      detail: ollama.detail || '',
      models: ollama.models,
      capabilities: ['chat', 'models', 'tags', 'openai-api'],
    },
    {
      id: 'external',
      name: 'OpenAI-compatible',
      runtime: 'external',
      kind: 'local',
      description: 'Colibri, LM Studio, vLLM, or any local server exposing /v1.',
      base: external.base,
      available: external.up,
      status: external.up ? 'online' : 'offline',
      detail: external.detail || '',
      models: external.models,
      capabilities: ['chat', 'models', 'openai-api', 'custom-base'],
      presets: [
        { name: 'Colibri', base: 'http://127.0.0.1:8081' },
        { name: 'LM Studio', base: 'http://127.0.0.1:1234' },
        { name: 'vLLM', base: 'http://127.0.0.1:8000' },
        { name: 'Ollama', base: 'http://127.0.0.1:11434' },
      ],
    },
  ]

  const cloudProviders = cloudResults.map(({ provider, keyConfigured, result }) => ({
    id: provider.id,
    name: provider.name,
    runtime: 'cloud',
    kind: 'cloud',
    description: keyConfigured ? 'Hosted API models.' : 'Hosted API models — add an API key to enable discovery.',
    base: provider.base,
    available: result.up,
    status: result.status,
    detail: result.detail || '',
    models: result.models,
    keyConfigured,
    keyEnv: provider.keyEnv,
    capabilities: ['chat', 'models', 'openai-api', 'cloud', provider.auth],
  }))
  const providers = [...localProviders, ...cloudProviders]

  const runtime = settings.engineRuntime || 'windows'
  const active = providers.find((p) => p.id === settings.engineProvider)
    || providers.find((p) => p.runtime === runtime && p.status === 'online')
    || providers.find((p) => p.runtime === runtime)
    || providers[0]
  return {
    active: {
      provider: active.id,
      runtime,
      model: settings.engineModel,
      status: active.status,
    },
    providers,
    generatedAt: new Date().toISOString(),
  }
}

export function cloudProvider(id) {
  return CLOUD_PROVIDERS.find((p) => p.id === id) || null
}

export function authForCloud(id, key) {
  const p = cloudProvider(id)
  return p && key ? authHeaders(p, key) : {}
}
