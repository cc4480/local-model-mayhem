import { useEffect, useMemo, useState } from 'react'
import s from './EngineStudio.module.css'

export type Provider = {
  id: string
  name: string
  runtime: Runtime
  kind?: string
  keyConfigured?: boolean
  keyEnv?: string
  description?: string
  base?: string
  available?: boolean
  status?: string
  detail?: string
  models?: EngineModel[]
  capabilities?: string[]
}

export type EngineModel = {
  id?: string
  path: string
  name: string
  size?: string
  engine?: string
  metadata?: {
    architecture?: string
    arch_raw?: string
    quant?: string
    experts?: number
    context_length?: number
    block_count?: number
    mtp_layers?: number
    loop_start?: number
    loop_end?: number
    loop_count?: number
  }
}

type EngineSettings = {
  engineModel: string
  engineExe: string
  engineRuntime?: 'windows' | 'wsl' | 'ollama' | 'external' | 'cloud'
  engineProvider?: string
  engineWslBin?: string
  engineBaseUrl?: string
  engineCtx: number
  engineThreads?: number
  engineGpuLayers?: number
  enginePort: number
  kvCacheType: 'f16' | 'f8_e4m3' | 'q8_0' | 'q4_0'
  engineArgs: string
}

type Props = {
  settings: EngineSettings
  models: EngineModel[]
  ollama: EngineModel[]
  providers?: Provider[]
  engineUp: boolean | null
  onSaveSettings: (patch: Partial<EngineSettings>) => Promise<unknown>
  onEngineRestarted: () => void
  onRefresh: () => void
}

type Runtime = 'windows' | 'wsl' | 'ollama' | 'external' | 'cloud'

const RUNTIMES: { id: Runtime; label: string; sub: string }[] = [
  { id: 'windows', label: 'llama.cpp', sub: 'Dense + MoE · Windows' },
  { id: 'wsl', label: 'Loop-9B', sub: 'Patched llama.cpp · WSL' },
  { id: 'ollama', label: 'Ollama', sub: 'OpenAI API · 11434' },
  { id: 'external', label: 'Colibri', sub: 'OpenAI API · manual serve' },
]

function archOf(m?: EngineModel | null): string {
  return String(m?.metadata?.architecture ?? '').toLowerCase()
}

function archLabel(m?: EngineModel | null): string {
  const a = archOf(m)
  if (a === 'loop9b') return 'Loop-9B'
  if (a === 'moe') return 'MoE'
  if (a === 'dense') return 'Dense'
  return 'Unknown'
}

function shortName(p: string): string {
  return p.split(/[\\/]/).pop() || p
}

function normPath(p: string): string {
  return String(p || '').split(String.fromCharCode(92)).join('/').toLowerCase()
}

function sameModel(m: EngineModel | undefined, value: string): boolean {
  if (!m) return false
  return normPath(m.path) === normPath(value) || m.name.toLowerCase() === value.toLowerCase()
}

function recommendedCtx(m?: EngineModel | null): number {
  const n = Number(m?.metadata?.context_length ?? 0)
  if (!Number.isFinite(n) || n <= 0) return 32768
  return Math.max(16384, Math.min(32768, n))
}

export default function EngineStudio({
  settings, models, ollama, providers, engineUp, onSaveSettings, onEngineRestarted, onRefresh,
}: Props) {
  const [runtime, setRuntime] = useState<Runtime>((settings.engineRuntime as Runtime) || 'windows')
  const [providerId, setProviderId] = useState(settings.engineProvider || 'llamacpp')
  const [model, setModel] = useState(settings.engineModel || '')
  const [ctx, setCtx] = useState(Number(settings.engineCtx) || 32768)
  const [threads, setThreads] = useState(Number(settings.engineThreads) || 4)
  const [gpuLayers, setGpuLayers] = useState(Number(settings.engineGpuLayers) || 0)
  const [kv, setKv] = useState<'f16' | 'f8_e4m3' | 'q8_0' | 'q4_0'>(settings.kvCacheType || 'f16')
  const [args, setArgs] = useState(settings.engineArgs || '')
  const [wslBin, setWslBin] = useState(settings.engineWslBin || '/home/one/src/loop9b-work/master/build/bin/llama-server')
  const [baseUrl, setBaseUrl] = useState(settings.engineBaseUrl || 'http://127.0.0.1:8081')
  const [useMtp, setUseMtp] = useState(false)
  const [apiKey, setApiKey] = useState('')
  const [keyBusy, setKeyBusy] = useState(false)
  const [keyNote, setKeyNote] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState<string | null>(null)
  const [dirty, setDirty] = useState(false)

  const localGgufs = useMemo(
    () => models.filter((m) => {
      const n = m.name.toLowerCase()
      return m.path.toLowerCase().endsWith('.gguf') && !/(mmproj|vocab|tokenizer)/.test(n)
    }),
    [models],
  )
  const activeProvider = providers?.find((p) => p.id === providerId) ?? providers?.find((p) => p.runtime === runtime) ?? null
  const fallbackChoices = runtime === 'ollama' ? ollama : (runtime === 'external' || runtime === 'cloud') ? [] : localGgufs
  const choices = activeProvider
    ? ((runtime === 'external' || runtime === 'cloud') ? (activeProvider.models ?? []) : (activeProvider.models?.length ? activeProvider.models : fallbackChoices))
    : fallbackChoices
  const selected = choices.find((m) => sameModel(m, model)) ?? null
  const selectedArch = archOf(selected)
  const displayArch = runtime === 'ollama' ? 'Ollama' : runtime === 'external' || runtime === 'cloud' ? 'Cloud' : archLabel(selected)
  const displayProviders: Provider[] = providers?.length
    ? providers
    : RUNTIMES.map((r) => ({
        id: r.id, name: r.label, runtime: r.id as Runtime,
        description: r.sub, detail: r.sub, status: '', models: [],
      }))

  useEffect(() => {
    if (runtime === 'external' || !choices.length) return
    const found = choices.find((m) => sameModel(m, model))
    if (found) {
      const actual = runtime === 'ollama' ? found.name : found.path
      if (actual !== model) setModel(actual)
      return
    }
    setModel(runtime === 'ollama' ? choices[0].name : choices[0].path)
  }, [choices, runtime])

  useEffect(() => {
    setRuntime((settings.engineRuntime as Runtime) || 'windows')
    setProviderId(settings.engineProvider || 'llamacpp')
    setModel(settings.engineModel || '')
    setCtx(Number(settings.engineCtx) || 32768)
    setThreads(Number(settings.engineThreads) || 4)
    setGpuLayers(Number(settings.engineGpuLayers) || 0)
    setKv(settings.kvCacheType || 'f16')
    setArgs(settings.engineArgs || '')
    setWslBin(settings.engineWslBin || '/home/one/src/loop9b-work/master/build/bin/llama-server')
    setBaseUrl(settings.engineBaseUrl || 'http://127.0.0.1:8081')
  }, [settings])

  function changeProvider(p: Provider) {
    const next = p.runtime
    setProviderId(p.id)
    setRuntime(next)
    setUseMtp(false)
    setDirty(true)
    setNote(null)
    setKeyNote(null)
    if (next === 'cloud') {
      setBaseUrl(p.base || '')
      const first = p.models?.[0]
      setModel(first ? (first.path || first.id || '') : '')
      return
    }
    const nextChoices = p.models?.length
      ? p.models
      : next === 'ollama' ? ollama : next === 'external' ? [] : localGgufs
    if (!nextChoices.some((m) => sameModel(m, model))) {
      const first = nextChoices[0]
      if (first) setModel(next === 'ollama' ? first.name : first.path)
    }
    if (next === 'wsl') {
      const loop = nextChoices.find((m) => archOf(m) === 'loop9b')
      if (loop) setModel(loop.path)
    }
  }

  function changeModel(value: string) {
    setModel(value)
    setUseMtp(false)
    setDirty(true)
    setNote(null)
    const picked = choices.find((m) => sameModel(m, value))
    if (runtime !== 'ollama' && archOf(picked) === 'loop9b' && runtime !== 'wsl') {
      setRuntime('wsl')
      setProviderId('loop9b')
    }
    if (runtime === 'wsl' && archOf(picked) !== 'loop9b' && picked) {
      setNote('This model is not Loop-9B; the WSL patched binary can still run it, but llama.cpp is the safer runtime.')
    }
    if (picked?.metadata?.context_length) setCtx(recommendedCtx(picked))
  }

  function resetAuto() {
    if (selected?.metadata?.context_length) setCtx(recommendedCtx(selected))
    if (selectedArch === 'loop9b') { setRuntime('wsl'); setProviderId('loop9b') }
    if (selectedArch === 'dense' || selectedArch === 'moe') { setRuntime('windows'); setProviderId('llamacpp') }
    setDirty(true)
  }

  async function apply() {
    if (!model) { setNote('Pick a model first.'); return }
    setBusy(true)
    setNote(runtime === 'ollama'
      ? 'Checking Ollama …'
      : runtime === 'external'
        ? 'Checking the external OpenAI endpoint …'
      : runtime === 'wsl'
        ? 'Loading through WSL. Loop-9B can take 4–6 minutes to page into RAM …'
        : 'Saving settings and restarting llama.cpp …')
    try {
      const mtpArgs = useMtp && selected?.metadata?.mtp_layers
        ? '--spec-type draft-mtp --spec-draft-n-max 2'
        : ''
      const launchArgs = [args.trim(), mtpArgs].filter(Boolean).join(' ')
      await onSaveSettings({
        engineModel: model,
        engineRuntime: runtime,
        engineProvider: providerId,
        engineWslBin: wslBin,
        engineBaseUrl: baseUrl,
        engineCtx: ctx,
        engineThreads: threads,
        engineGpuLayers: gpuLayers,
        kvCacheType: kv,
        engineArgs: launchArgs,
      })
      const r = await fetch('/api/engine/restart', { method: 'POST' })
      const d = await r.json()
      if (!d.ok) throw new Error(d.error || 'restart failed')
      setDirty(false)
      setNote(runtime === 'ollama'
        ? 'Ollama is answering. Chat now uses the selected Ollama model.'
        : runtime === 'external'
          ? `Colibri/OpenAI endpoint is answering at ${baseUrl}. Chat uses model ${model}.`
          : `Loaded ${shortName(model)} — ${archLabel(selected)}.`)
      onEngineRestarted()
      onRefresh()
    } catch (e: any) {
      setNote('Apply failed: ' + String(e?.message ?? e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className={s.studio}>
      <div className={s.head}>
        <div>
          <div className={s.kicker}>MODEL · ARCHITECTURE · RUNTIME</div>
          <h2 className={s.title}>One place to load the right engine</h2>
          <p className={s.sub}>
            Pick a model, let the GGUF header choose the architecture, then apply. Loop-9B uses the
            patched WSL binary; dense and MoE models use llama.cpp; Ollama and Colibri use their own
            OpenAI-compatible APIs.
          </p>
        </div>
        <span className={`${s.status} ${engineUp ? s.up : s.down}`}>
          {engineUp ? 'ENGINE LIVE' : 'ENGINE DOWN'}
        </span>
      </div>

      <div className={s.runtimes} role="group" aria-label="Runtime">
        {displayProviders.map((p) => (
          <button
            key={p.id}
            type="button"
            className={`${s.runtime} ${providerId === p.id ? s.runtimeOn : ''}`}
            onClick={() => changeProvider(p)}
            aria-pressed={providerId === p.id}
            title={p.detail || p.description || p.name}
          >
            <span className={s.runtimeName}>
              <span className={s.providerName}>{p.name}</span>
              {p.status ? <em className={`${s.providerState} ${p.status === 'online' ? s.providerUp : p.status === 'ready' ? s.providerReady : p.status === 'needs-key' ? s.providerNeedsKey : s.providerDown}`}>{p.status}</em> : null}
            </span>
            <span className={s.runtimeSub}>{p.detail || p.description || ''}</span>
          </button>
        ))}
      </div>

      <div className={s.grid}>
        <div className={s.field}>
          <label className={s.label} htmlFor="engine-model-select">Model</label>
          {(runtime === 'external' || runtime === 'cloud') && choices.length === 0 ? (
            <input
              id="engine-model-select"
              className={s.input}
              value={model}
              onChange={(e) => { setModel(e.target.value); setDirty(true); setNote(null) }}
              placeholder="model id served by coli (e.g. glm52)"
              spellCheck={false}
            />
          ) : (
            <select
              id="engine-model-select"
              className={s.select}
              value={model}
              onChange={(e) => changeModel(e.target.value)}
            >
              {choices.length === 0 && <option value="">No models found on this runtime</option>}
              {choices.map((m) => (
                <option key={m.path || m.name} value={runtime === 'ollama' ? m.name : m.path}>
                  {runtime === 'ollama' ? `${m.name} · Ollama` : `${m.name} · ${archLabel(m)} · ${m.metadata?.quant ?? '?'}`}
                </option>
              ))}
            </select>
          )}
          <div className={s.facts}>
            <span className={`${s.badge} ${selectedArch === 'loop9b' ? s.badgeLoop : selectedArch === 'moe' ? s.badgeMoe : s.badgeDense}`}>
              {displayArch}
            </span>
            {selected?.metadata?.quant && <span className={s.badge}>{selected.metadata.quant}</span>}
            {selected?.metadata?.experts ? <span className={s.badge}>{selected.metadata.experts} experts</span> : null}
            {selected?.metadata?.context_length ? <span className={s.badge}>ctx {Number(selected.metadata.context_length).toLocaleString()}</span> : null}
            {selected?.metadata?.loop_count ? <span className={s.badge}>loop ×{selected.metadata.loop_count}</span> : null}
            {selected?.metadata?.mtp_layers ? <span className={s.badge}>MTP {selected.metadata.mtp_layers}</span> : null}
            {selected?.size && <span className={s.badge}>{selected.size}</span>}
          </div>
          {(runtime === 'external' || runtime === 'cloud') && (
            <div className={s.field} style={{ marginTop: 8 }}>
              <label className={s.label} htmlFor="engine-base-url">OpenAI base URL</label>
              <input id="engine-base-url" className={s.input} value={baseUrl}
                onChange={(e) => { setBaseUrl(e.target.value); setDirty(true) }} spellCheck={false} />
            </div>
          )}
        </div>

        <div className={s.field}>
          <label className={s.label} htmlFor="engine-ctx">Context</label>
          <input id="engine-ctx" className={s.input} type="number" min={16384} step={1024}
            value={ctx} onChange={(e) => { setCtx(Number(e.target.value) || 32768); setDirty(true) }} />
          <p className={s.hint}>Model supports {selected?.metadata?.context_length ? Number(selected.metadata.context_length).toLocaleString() : 'unknown'} tokens. 32K is the safe working window.</p>
        </div>
      </div>

      <div className={s.grid3}>
        <div className={s.field}>
          <label className={s.label} htmlFor="engine-threads">Threads</label>
          <input id="engine-threads" className={s.input} type="number" min={1} max={64}
            value={threads} onChange={(e) => { setThreads(Number(e.target.value) || 4); setDirty(true) }} />
        </div>
        <div className={s.field}>
          <label className={s.label} htmlFor="engine-gpu">GPU layers</label>
          <input id="engine-gpu" className={s.input} type="number" min={0} max={999}
            value={gpuLayers} onChange={(e) => { setGpuLayers(Number(e.target.value) || 0); setDirty(true) }} />
        </div>
        <div className={s.field}>
          <label className={s.label} htmlFor="engine-kv">KV cache</label>
          <select id="engine-kv" className={s.select} value={kv} onChange={(e) => { setKv(e.target.value as 'f16' | 'f8_e4m3' | 'q8_0' | 'q4_0'); setDirty(true) }}>
            <option value="f16">F16 — full</option>
            <option value="f8_e4m3">FP8 — half</option>
            <option value="q8_0">Q8_0 — half</option>
            <option value="q4_0">Q4_0 — quarter</option>
          </select>
        </div>
      </div>

      {runtime === 'wsl' && (
        <div className={s.field}>
          <label className={s.label} htmlFor="engine-wsl-bin">WSL patched llama-server</label>
          <input id="engine-wsl-bin" className={s.input} value={wslBin}
            onChange={(e) => { setWslBin(e.target.value); setDirty(true) }} spellCheck={false} />
        </div>
      )}

      <div className={s.field}>
        <label className={s.label} htmlFor="engine-extra">Extra launch args</label>
        <input id="engine-extra" className={s.input} value={args}
          onChange={(e) => { setArgs(e.target.value); setDirty(true) }}
          placeholder="-fa on --no-mmap" spellCheck={false} />
      </div>

      {runtime === 'cloud' && activeProvider ? (
        <div className={s.field}>
          <label className={s.label} htmlFor="provider-key">API key</label>
          <div className={s.keyRow}>
            <input
              id="provider-key"
              className={s.input}
              type="password"
              autoComplete="off"
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              placeholder={activeProvider.keyConfigured ? 'Key saved — paste a new key to replace it' : `Paste ${activeProvider.name} API key`}
            />
            <button className={s.ghost} disabled={keyBusy || !apiKey.trim()} onClick={async () => {
              setKeyBusy(true)
              setKeyNote(null)
              try {
                const r = await fetch('/api/providers/' + encodeURIComponent(activeProvider.id) + '/key', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ key: apiKey.trim() }),
                })
                const d = await r.json()
                if (!d.ok) throw new Error(d.error || 'save failed')
                setApiKey('')
                setKeyNote('Key saved locally. Refreshing model discovery…')
                onRefresh()
              } catch (e: any) {
                setKeyNote('Key save failed: ' + String(e?.message ?? e))
              } finally { setKeyBusy(false) }
            }}>{keyBusy ? 'Saving…' : 'Save key'}</button>
          </div>
          <p className={s.hint}>
            {keyNote || (activeProvider.keyConfigured
              ? 'A key is configured. Stored in secrets.json, never returned to the browser.'
              : `Not configured. You can also set ${activeProvider.keyEnv || 'the provider env var'} before starting the app.`)}
          </p>
        </div>
      ) : null}

      {selectedArch === 'loop9b' && selected?.metadata?.mtp_layers ? (
        <label className={s.check}>
          <input type="checkbox" checked={useMtp} onChange={(e) => { setUseMtp(e.target.checked); setDirty(true) }} />
          Use the optional MTP draft head (blk.{Number(selected.metadata.block_count || 1) - 1}); ignored without this flag.
        </label>
      ) : null}

      <div className={s.actions}>
        <button className={s.apply} onClick={apply} disabled={busy || !model}>
          {busy ? 'Applying…' : 'Apply & load model'}
        </button>
        <button className={s.ghost} onClick={resetAuto} disabled={busy}>Use recommended</button>
        <button className={s.ghost} onClick={onRefresh} disabled={busy}>Refresh library</button>
        <button className={s.ghost} onClick={() => document.getElementById('hf-repo')?.scrollIntoView({ behavior: 'smooth', block: 'center' })}>Add from HF</button>
        <button className={s.ghost} onClick={() => document.getElementById('ollama-pull')?.scrollIntoView({ behavior: 'smooth', block: 'center' })}>Pull Ollama</button>
        {dirty && <span className={s.dirty}>Unsaved changes</span>}
      </div>
      {note && <p className={s.note} role="status">{note}</p>}
      <p className={s.foot}>
        GGUF architecture is read from the file header. Dense/MoE models use the llama.cpp interface;
        Loop-9B automatically selects the patched WSL build. Ollama talks to 127.0.0.1:11434.
        Colibri is an external POSIX engine: start it yourself with
        <code>coli serve --model &lt;dir&gt; --port 8081</code>, then point the base URL here.
      </p>
    </div>
  )
}
