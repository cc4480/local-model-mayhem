const $ = (s) => document.querySelector(s);
let INFO = null;
let selectedJob = null;
let updateArmed = false;

let selectedService = null;
let chatHistory = [];
let pendingChat = null;

function esc(v) {
  return String(v == null ? '' : v).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

// ---------- tabs ----------
document.querySelectorAll('.tab').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach(b => b.classList.remove('active'));
    document.querySelectorAll('.panel').forEach(p => p.classList.remove('active'));
    btn.classList.add('active');
    $('#panel-' + btn.dataset.tab).classList.add('active');
  });
});

// ---------- info ----------
async function loadInfo() {
  INFO = await (await fetch('/api/info')).json();
  $('#repo-path').textContent = INFO.repo;
  const badges = [
    ['Python ' + INFO.python, ''],
    ['torch ' + INFO.torch, INFO.cuda_available ? 'good' : 'warn'],
    ['CUDA: ' + (INFO.cuda_available ? 'yes' : 'no — CPU only'), INFO.cuda_available ? 'good' : 'warn'],
    ['transformers ' + INFO.transformers, ''],
    ['airllm ' + INFO.airllm, 'good'],
    ['bnb ' + (INFO.bitsandbytes || 'none'), INFO.bitsandbytes ? 'good' : 'warn'],
    ['CPU dequant: ' + (INFO.cpu_dequant_supported ? 'yes' : 'no'), INFO.cpu_dequant_supported ? 'good' : 'warn'],
    ['llama.cpp b' + (INFO.llama_build || '?'), INFO.llama_build ? 'good' : 'warn'],
    ['GGUF models: ' + INFO.gguf_models.length, ''],
    ['colibri ' + (INFO.colibri.version || 'none'), INFO.colibri.version ? 'good' : 'warn'],
  ];
  $('#env-badges').innerHTML = badges.map(([t,c]) => `<span class="badge ${c}">${esc(t)}</span>`).join('');

  $('#gguf-model-select').innerHTML = INFO.gguf_models.map(m =>
    `<option value="${esc(m.path)}">${esc(m.name)} (${(m.size/1e6).toFixed(0)} MB)</option>`).join('');
  if (INFO.llama_cli) $('#llama-cli-path').value = INFO.llama_cli;
  $('#llama-build-note').textContent = INFO.llama_version ? ('Using ' + INFO.llama_version) : 'No llama.cpp build found';

  const cb = INFO.colibri;
  $('#colibri-note').textContent = `${cb.version || 'coli not found'} · ${Object.keys(cb.commands).length} subcommands · ${cb.repo}`;
  $('#colibri-sub').innerHTML = Object.keys(cb.commands).map(s => `<option value="${esc(s)}">${esc(s)}</option>`).join('');
  renderColibriFields();
  $('#service-gguf-select').innerHTML = INFO.gguf_models.map(m =>
    `<option value="${esc(m.path)}">${esc(m.name)}</option>`).join('');
  toggleServiceKind();
  refreshServices();
  const lp = INFO.loop9b;
  $('#loop9b-note').textContent = `${lp.repo} · ${Object.keys(lp.commands).length} commands`;
  $('#loop9b-command').innerHTML = Object.entries(lp.commands).map(([id, s]) =>
    `<option value="${esc(id)}">${esc(s.label)}</option>`).join('');
  $('#loop9b-doc-select').innerHTML = lp.docs.map(d => `<option value="${esc(d)}">${esc(d)}</option>`).join('');
  renderLoop9bFields();
  loadLoop9bDoc('README.md');
  toggleEngine();

  const sel = $('#script-select');
  sel.innerHTML = Object.entries(INFO.scripts).map(([id, s]) => `<option value="${esc(id)}">${esc(s.label)}</option>`).join('');
  renderScriptFields();
  renderReference();
}

function renderReference() {
  const overrides = Object.entries(INFO.arch_overrides).map(([a,c]) => `<li><code>${esc(a)}</code> → ${esc(c)}</li>`).join('');
  const scripts = Object.entries(INFO.scripts).map(([id,s]) => `<li>${esc(s.label)} — <code>${esc(s.path)}</code></li>`).join('');
  const cards = [
    ['Machine', `<p><b>Python</b> ${esc(INFO.python)}<br><b>Executable</b> <code>${esc(INFO.python_exe)}</code><br><b>torch</b> ${esc(INFO.torch)}<br><b>transformers</b> ${esc(INFO.transformers)}<br><b>airllm</b> ${esc(INFO.airllm)}<br><b>CUDA</b> ${INFO.cuda_available ? 'available' : '<span style="color:#fbbf24">not available — CPU inference only</span>'}</p>`],
    ['Quantized HF shards', `<p><b>bitsandbytes</b> ${esc(INFO.bitsandbytes || 'not installed')}<br><b>CPU 4bit/8bit dequant</b> ${INFO.cpu_dequant_supported ? 'enabled (no CUDA GPU required)' : 'unavailable'}</p><p>AirLLM's <code>compression='4bit'|'8bit'</code> shards can be created and streamed on this CPU-only Windows host with bitsandbytes 0.50+. Disk savings remain; throughput is CPU-bound.</p>`],
    ['llama.cpp / GGUF', `<p><b>Build</b> ${esc(INFO.llama_version || 'none')}<br><b>Executable</b> <code>${esc(INFO.llama_cli || 'none')}</code><br><b>Discovered GGUFs</b> ${INFO.gguf_models.length}</p><ul>${INFO.gguf_models.map(m => `<li>${esc(m.name)} — ${(m.size/1e9).toFixed(2)} GB</li>`).join('')}</ul>`],
    ['Colibri', `<p><b>Version</b> ${esc(INFO.colibri.version || 'none')}<br><b>Repo</b> <code>${esc(INFO.colibri.repo)}</code><br><b>Subcommands</b> ${Object.keys(INFO.colibri.commands).length}</p><p>The Colibri tab renders every flag from each subcommand's <code>--help</code>, with extra args and an options viewer.</p>`],
    ['Architecture overrides', `<ul>${overrides}</ul><p>Everything else goes through <code>AirLLMBaseModel</code> (generic streaming).</p>`],
    ['Quick start (Python)', `<pre>from airllm import AutoModel\nmodel = AutoModel.from_pretrained("org/model", device="cpu")\nout = model.generate(input_ids, max_new_tokens=32)</pre>`],
    ['Available scripts', `<ul>${scripts}</ul>`],
    ['Limits on this machine', `<p>CPU-only inference (${esc(INFO.torch)}); no CUDA GPU here. <code>bitsandbytes</code> 0.50+ supplies CPU 4bit/8bit dequant, so AirLLM compression does <b>not</b> require CUDA on this machine. Kimi K3 / Flash-Next still need extra packages and very large checkpoints; CPU streaming is slow.</p>`],
    ['Notes', `<p>Jobs run in the project venv at <code>${esc(INFO.python_exe)}</code>. Logs and results stay in memory in this browser session only. Nothing is sent off-machine except the Hugging Face downloads you explicitly request.</p>`],
  ];
  $('#reference-body').innerHTML = cards.map(([t,b]) => `<div class="ref-card"><h3>${esc(t)}</h3>${b}</div>`).join('');
}

// ---------- script fields ----------
function renderScriptFields() {
  const id = $('#script-select').value;
  const script = INFO && INFO.scripts[id];
  if (!script) { $('#script-fields').innerHTML = ''; return; }
  $('#script-fields').innerHTML = script.args.map(a => {
    const label = esc(a.label || a.n);
    const name = esc(a.n);
    if (a.type === 'flag') {
      return `<div class="field check"><label><input name="${name}" type="checkbox"> ${label}</label></div>`;
    }
    if (a.type === 'select') {
      const opts = (a.options || []).map(o => `<option value="${esc(o)}">${esc(o || 'none')}</option>`).join('');
      return `<div class="field"><label>${label}</label><select name="${name}">${opts}</select></div>`;
    }
    return `<div class="field"><label>${label}</label><input name="${name}" type="${a.type === 'number' ? 'number' : 'text'}" value="${esc(a.default || '')}"></div>`;
  }).join('');
}
$('#script-select').addEventListener('change', renderScriptFields);

// ---------- colibri command fields ----------
function colibriFieldHTML(s) {
  const flag = esc(s.name);
  const label = esc(s.name + (s.default ? ' = ' + s.default : ''));
  const title = esc(s.help || '');
  if (s.type === 'flag') {
    return `<div class="field check" title="${title}"><label><input type="checkbox" data-flag="${flag}"> ${label}</label></div>`;
  }
  if (s.type === 'select') {
    const opts = (s.choices || []).map(c => `<option value="${esc(c)}">${esc(c)}</option>`).join('');
    return `<div class="field" title="${title}"><label>${label}</label><select data-flag="${flag}">${opts}</select></div>`;
  }
  return `<div class="field" title="${title}"><label>${label}</label><input data-flag="${flag}" type="${s.type === 'number' ? 'number' : 'text'}" placeholder="${esc(s.default || '')}"></div>`;
}

function commonColibriFlags() {
  // Inherited from the `common` parser in c/coli (parents=[common] on most subcommands).
  return new Set(['--model', '--ram', '--auto-tier', '--no-tune-profile', '--ctx', '--gpu',
    '--vram', '--policy', '--repin', '--xdna', '--cap', '--ngen', '--topp', '--topk',
    '--effort', '--think', '--no-think', '--temp', '--cluster-workers', '--cluster-coordinator']);
}

function renderColibriFields() {
  const sub = $('#colibri-sub').value;
  const specs = ((INFO.colibri.commands[sub] || {}).args || []).filter(s => s.name !== '--help');
  const common = commonColibriFlags();
  const shared = specs.filter(s => common.has(s.name));
  const specific = specs.filter(s => !common.has(s.name));
  const groups = [
    ['Model & runtime — shared by every command', shared, true],
    [`${sub} — command-specific options`, specific, false],
  ];
  $('#colibri-fields').innerHTML = groups.filter(g => g[1].length).map(([label, list, open]) =>
    `<details class="fieldset"${open ? ' open' : ''}><summary>${esc(label)} (${list.length})</summary><div class="script-fields">${list.map(colibriFieldHTML).join('')}</div></details>`
  ).join('');
}
$('#colibri-sub').addEventListener('change', renderColibriFields);

function colibriConfig(helpOnly) {
  const fields = {};
  document.querySelectorAll('#colibri-fields [data-flag]').forEach(el => {
    fields[el.dataset.flag] = el.type === 'checkbox' ? el.checked : el.value;
  });
  const form = $('#form-colibri');
  return {
    subcommand: form.elements['subcommand'].value,
    fields,
    positional: form.elements['positional'].value,
    extra_args: form.elements['extra_args'].value,
    help_only: helpOnly,
  };
}
$('#form-colibri').addEventListener('submit', e => { e.preventDefault(); launch('/api/job/colibri', colibriConfig(false)); });
$('#btn-colibri-help').addEventListener('click', () => launch('/api/job/colibri', colibriConfig(true)));
document.querySelectorAll('[data-coli]').forEach(btn => btn.addEventListener('click', () => {
  launch('/api/job/colibri', { subcommand: btn.dataset.coli, fields: {}, positional: '', extra_args: '', help_only: false });
}));

// ---------- loop9b turbo ----------
function renderLoop9bFields() {
  const sid = $('#loop9b-command').value;
  const spec = INFO.loop9b.commands[sid] || { fields: [], note: '', path: '' };
  $('#loop9b-fields').innerHTML = spec.fields.map(f => {
    const id = esc(f.n), label = esc(f.label + (f.mode === 'env' ? ' [env]' : ' [arg]'));
    if (f.type === 'select') {
      const opts = (f.options || []).map(o => `<option value="${esc(o)}"${o === f.default ? ' selected' : ''}>${esc(o || 'unset')}</option>`).join('');
      return `<div class="field"><label>${label}</label><select data-loop9b="${id}">${opts}</select></div>`;
    }
    return `<div class="field"><label>${label}</label><input data-loop9b="${id}" type="${f.type === 'number' ? 'number' : 'text'}" value="${esc(f.default || '')}" placeholder="${esc(f.placeholder || '')}"></div>`;
  }).join('');
  $('#loop9b-cmd-note').textContent = `${spec.path} — ${spec.note}`;
  // Extra arguments: only benchmark/MTP commands get the MTP flags.
  // Build and verification scripts must start clean so stale flags never leak.
  const extra = $('#form-loop9b [name="extra_args"]');
  if (extra) {
    const mtp = sid === 'bench_chozen' || sid === 'bench_multiturn' || sid === 'verify_mtp';
    extra.value = mtp ? '--spec-type draft-mtp --spec-draft-n-max 2' : '';
  }
}
$('#loop9b-command').addEventListener('change', renderLoop9bFields);

async function loadLoop9bDoc(name) {
  try {
    const d = await (await fetch('/api/loop9b/doc?name=' + encodeURIComponent(name))).json();
    $('#loop9b-doc').textContent = d.text || d.error || '(empty)';
  } catch (e) { $('#loop9b-doc').textContent = String(e); }
}
$('#loop9b-doc-select').addEventListener('change', e => loadLoop9bDoc(e.target.value));

$('#form-loop9b').addEventListener('submit', e => {
  e.preventDefault();
  const form = e.target;
  const fields = {};
  document.querySelectorAll('#loop9b-fields [data-loop9b]').forEach(el => { fields[el.dataset.loop9b] = el.value; });
  launch('/api/job/loop9b', {
    command: form.elements['command'].value,
    fields,
    extra_args: form.elements['extra_args'].value,
  });
});

// ---------- persistent servers ----------
function toggleServiceKind() {
  const kind = $('#service-kind').value;
  $('#service-model-colibri').classList.toggle('hidden', kind !== 'colibri');
  $('#service-model-llama').classList.toggle('hidden', kind !== 'llama');
  $('#service-model-sensenova').classList.toggle('hidden', kind !== 'sensenova');
}
$('#service-kind').addEventListener('change', toggleServiceKind);

function serviceConfig() {
  const form = $('#form-service');
  const kind = form.elements['kind'].value;
  const fields = {};
  const ctx = form.elements['ctx'].value.trim();
  if (kind === 'colibri') {
    const model = form.elements['colibri_model'].value.trim();
    if (model) fields['--model'] = model;
    if (ctx) fields['--ctx'] = ctx;
  }
  return {
    kind,
    host: form.elements['host'].value.trim(),
    port: form.elements['port'].value.trim(),
    ctx,
    threads: form.elements['threads'].value.trim(),
    n_gpu_layers: form.elements['n_gpu_layers'].value.trim(),
    model_id: form.elements['model_id'].value.trim(),
    extra_args: form.elements['extra_args'].value.trim(),
    model: kind === 'llama' ? form.elements['gguf_model'].value
      : (kind === 'sensenova' ? form.elements['sensenova_model'].value : ''),
    fields,
  };
}

$('#form-service').addEventListener('submit', async e => {
  e.preventDefault();
  try {
    const svc = await postJSON('/api/services/start', serviceConfig());
    selectedService = svc.id;
    await refreshServices();
  } catch (err) { setLog('Could not start server: ' + err.message); }
});

function serviceReadiness(s) {
  if (s.status !== 'running') return 'idle';
  if (s.ready) return 'ready';
  return 'starting';
}
function readinessLabel(s) {
  return s.readiness || (s.ready ? 'Ready' : 'Starting / Loading weights into RAM...');
}

async function refreshServices() {
  const list = await (await fetch('/api/services')).json();
  if (!list.length) {
    $('#service-list').innerHTML = '<p class="note">No servers started.</p>';
    $('#chat-box').classList.add('hidden');
    return;
  }
  if (!selectedService || !list.some(s => s.id === selectedService)) selectedService = list[0].id;
  $('#service-list').innerHTML = list.map(s => `
    <div class="service-card ${s.id === selectedService ? 'selected' : ''}" data-sid="${esc(s.id)}">
      <div class="row"><strong>${esc(s.title)}</strong><span class="status ${serviceReadiness(s)}">${esc(readinessLabel(s))}</span><span class="note">pid ${esc(s.pid)} · ${esc(s.host)}:${esc(s.port)}</span></div>
      <div class="row" style="margin-top:6px"><button data-action="stop">Stop</button><button data-action="remove">Remove</button><span class="note">${esc(s.model || '')}</span></div>
      <pre>${esc((s.logs || []).slice(-12).join('\n'))}</pre>
    </div>`).join('');
  const cur = list.find(s => s.id === selectedService);
  $('#chat-box').classList.remove('hidden');
  const ready = !!(cur.ready && cur.status === 'running');
  $('#chat-target').textContent = `${cur.kind} · ${cur.host}:${cur.port} · ${esc(readinessLabel(cur))} · ${cur.model_id || 'model auto'}`;
  const send = $('#form-service-chat button[type="submit"]');
  if (send) send.disabled = !ready;
  const models = $('#btn-models');
  if (models) models.disabled = !ready;
}

$('#service-list').addEventListener('click', async e => {
  const card = e.target.closest('.service-card');
  if (!card) return;
  const sid = card.dataset.sid;
  const action = e.target.dataset.action;
  if (action === 'stop' || action === 'remove') {
    try {
      if (action === 'stop') await postJSON('/api/services/' + encodeURIComponent(sid) + '/stop', {});
      else {
        const r = await fetch('/api/services/' + encodeURIComponent(sid), { method: 'DELETE' });
        if (!r.ok) throw new Error('remove failed');
        if (selectedService === sid) selectedService = null;
      }
    } catch (err) { setLog(err.message); }
  } else {
    selectedService = sid;
  }
  refreshServices();
});

$('#form-service-chat').addEventListener('submit', e => {
  e.preventDefault();
  if (!selectedService) return setLog('Start or select a server first.');
  const cfg = formJSON(e.target);
  cfg.sid = selectedService;
  cfg.history = JSON.stringify(chatHistory);
  pendingChat = cfg.prompt;
  launch('/api/job/service-chat', cfg);
});

function renderChat() {
  const el = $('#chat-transcript');
  if (!el) return;
  if (!chatHistory.length) { el.textContent = 'No messages yet.'; return; }
  el.innerHTML = '';
  for (const msg of chatHistory) {
    const role = ['user', 'assistant', 'tool', 'error'].includes(msg.role) ? msg.role : 'tool';
    const label = {user: 'You', assistant: 'Assistant', tool: 'Tool', error: 'Error'}[role];
    const row = document.createElement('div');
    row.className = 'chat-line chat-' + role;
    const who = document.createElement('span');
    who.className = 'chat-who';
    who.textContent = label + ': ';
    const body = document.createElement('span');
    body.className = 'chat-text';
    body.textContent = msg.content;
    row.append(who, body);
    el.appendChild(row);
  }
  el.scrollTop = el.scrollHeight;
}
$('#btn-clear-chat').addEventListener('click', () => { chatHistory = []; renderChat(); });
$('#btn-models').addEventListener('click', async () => {
  if (!selectedService) return setLog('Start or select a server first.');
  try {
    const r = await fetch('/api/services/' + encodeURIComponent(selectedService) + '/models');
    const data = await r.json();
    setLog(JSON.stringify(data, null, 2));
  } catch (err) { setLog(err.message); }
});
setInterval(refreshServices, 3000);

// ---------- engine toggle ----------
function toggleEngine() {
  const engine = $('#engine-select').value;
  $('#form-infer').classList.toggle('hidden', engine !== 'airllm');
  $('#form-gguf').classList.toggle('hidden', engine !== 'gguf');
}
$('#engine-select').addEventListener('change', toggleEngine);

// ---------- forms ----------
function formJSON(form) {
  const out = {};
  for (const el of form.elements) {
    if (!el.name) continue;
    if (el.type === 'checkbox') out[el.name] = el.checked;
    else out[el.name] = el.value;
  }
  return out;
}

async function postJSON(url, payload) {
  const r = await fetch(url, { method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(payload) });
  const data = await r.json();
  if (!r.ok) throw new Error(data.error || 'request failed');
  return data;
}

async function launch(url, payload) {
  try {
    const { id } = await postJSON(url, payload);
    selectedJob = id;
    await refreshJobs();
    await refreshJob();
  } catch (e) {
    setLog('Could not start job: ' + e.message);
  }
}

$('#form-infer').addEventListener('submit', e => { e.preventDefault(); launch('/api/job/infer', formJSON(e.target)); });
$('#form-gguf').addEventListener('submit', e => {
  e.preventDefault();
  const cfg = formJSON(e.target);
  if ((cfg.custom_gguf || '').trim()) cfg.gguf_model = cfg.custom_gguf.trim();
  delete cfg.custom_gguf;
  launch('/api/job/gguf', cfg);
});
$('#btn-llama-update').addEventListener('click', () => { updateArmed = true; launch('/api/job/llama-update', {}); });
$('#form-checkpoint').addEventListener('submit', e => { e.preventDefault(); launch('/api/job/checkpoint', formJSON(e.target)); });
$('#form-script').addEventListener('submit', e => {
  e.preventDefault();
  const cfg = formJSON(e.target);
  cfg.help_only = false;
  launch('/api/job/script', cfg);
});
$('#btn-help').addEventListener('click', () => {
  const cfg = formJSON($('#form-script'));
  cfg.help_only = true;
  launch('/api/job/script', cfg);
});

// ---------- jobs ----------
function setLog(text) { $('#job-log').textContent = text; $('#result-wrap').classList.add('hidden'); }

function logKind(line) {
  const s = String(line).trim();
  if (/\b(?:error|exception|traceback|failed)\b/i.test(s) || /^\[exited rc=[1-9]/.test(s)) return 'error';
  if (/^\[stderr\]/i.test(s) || /^(?:warn|warning)\b/i.test(s)) return 'tool';
  if (/^\$ /.test(s) || /^(?:env|cwd|GGUF validated|Downloading|Pulling)/.test(s)) return 'tool';
  if (/^(?:you|user):/i.test(s)) return 'user';
  if (/^(?:assistant|model):/i.test(s)) return 'assistant';
  return 'plain';
}

function renderLogLines(el, lines) {
  el.textContent = '';
  for (const line of lines) {
    const span = document.createElement('span');
    span.className = 'log-line log-' + logKind(line);
    span.textContent = line;
    el.appendChild(span);
    el.appendChild(document.createTextNode('\n'));
  }
}

function jobStatusLabel(job) {
  const code = job && job.result ? job.result.exit_code : null;
  if (job && job.status === 'done' && code !== null && code !== undefined) {
    return Number(code) === 0 ? 'done' : `failed (exit ${code})`;
  }
  if (job && (job.status === 'error' || job.error)) return 'failed';
  return (job && job.status) || 'queued';
}

async function refreshJobs() {
  const jobs = await (await fetch('/api/jobs')).json();
  const sel = $('#job-select');
  const current = selectedJob || sel.value;
  sel.innerHTML = jobs.map(j => `<option value="${esc(j.id)}">${esc(jobStatusLabel(j))} · ${esc(j.title)} (${esc(j.id)})</option>`).join('');
  if (current && jobs.some(j => j.id === current)) sel.value = current;
  selectedJob = sel.value || null;
}

let lastJobBadge = null;

async function refreshJob() {
  if (!selectedJob) return;
  const job = await (await fetch('/api/job/' + encodeURIComponent(selectedJob))).json();
  const badge = `${job.id}:${job.status}:${job.result?.exit_code ?? ''}:${job.error ? 1 : 0}`;
  if (badge !== lastJobBadge) {
    lastJobBadge = badge;
    refreshJobs();
  }
  if (job.error) {
    setLog(String(job.error));
    if (job.kind === 'service-chat' && pendingChat) {
      chatHistory.push({ role: 'user', content: pendingChat });
      chatHistory.push({ role: 'error', content: String(job.error) });
      pendingChat = null;
      renderChat();
    }
    return;
  }
  const status = $('#job-status');
  const chatActive = job.kind === 'service-chat' && (job.status === 'queued' || job.status === 'running');
  const ready = chatActive && (job.logs || []).some(line => /\bReady\b/.test(line));
  const exitCode = job.result?.exit_code;
  const failedExit = job.status === 'done' && exitCode !== null && exitCode !== undefined && Number(exitCode) !== 0;
  status.className = 'status ' + (failedExit ? 'error' : chatActive ? (ready ? 'ready chip-ready' : 'starting') : job.status);
  status.dataset.state = chatActive ? (ready ? 'ready' : 'starting') : '';
  status.textContent = failedExit
    ? `failed (exit ${exitCode})`
    : chatActive ? (ready ? 'Ready' : 'Starting / Loading weights into RAM...') : job.status;
  const typing = $('#chat-typing');
  if (typing) typing.classList.toggle('hidden', !chatActive);
  $('#job-title').textContent = job.title || '';
  const log = $('#job-log');
  const atBottom = log.scrollTop + log.clientHeight >= log.scrollHeight - 40;
  renderLogLines(log, job.logs.length ? job.logs : ['(no output yet)']);
  if (atBottom) log.scrollTop = log.scrollHeight;
  if (job.result != null) {
    $('#result-wrap').classList.remove('hidden');
    $('#job-result').textContent = typeof job.result === 'string' ? job.result : JSON.stringify(job.result, null, 2);
  } else {
    $('#result-wrap').classList.add('hidden');
  }
  if (job.kind === 'llama-update' && job.status === 'done' && updateArmed) {
    updateArmed = false;
    loadInfo();
  }
  if (job.kind === 'service-chat' && job.status === 'done' && pendingChat) {
    const answer = (job.result && job.result.text) || '';
    chatHistory.push({ role: 'user', content: pendingChat });
    chatHistory.push({ role: 'assistant', content: answer });
    pendingChat = null;
    renderChat();
  }
  if (job.kind === 'service-chat' && job.status === 'error' && pendingChat) {
    chatHistory.push({ role: 'user', content: pendingChat });
    chatHistory.push({ role: 'error', content: 'Chat job ended without a response.' });
    pendingChat = null;
    renderChat();
  }
}

$('#job-select').addEventListener('change', e => { selectedJob = e.target.value; refreshJob(); });
$('#btn-stop').addEventListener('click', async () => {
  if (!selectedJob) return;
  await postJSON('/api/job/' + encodeURIComponent(selectedJob) + '/stop', {});
  refreshJob();
});
$('#btn-clear').addEventListener('click', () => { selectedJob = null; $('#job-select').value = ''; setLog('No job selected.'); $('#job-status').className = 'status idle'; $('#job-status').textContent = 'idle'; $('#job-title').textContent = ''; });
$('#btn-expand').addEventListener('click', () => {
  const consoleEl = document.querySelector('.console');
  const expanded = consoleEl.classList.toggle('expanded');
  $('#btn-expand').textContent = expanded ? 'Collapse' : 'Expand';
});
$('#btn-copy').addEventListener('click', async () => {
  const log = $('#job-log').textContent;
  const result = $('#result-wrap').classList.contains('hidden') ? '' : '\n\nRESULT\n' + $('#job-result').textContent;
  try { await navigator.clipboard.writeText(log + result); $('#btn-copy').textContent = 'Copied'; }
  catch (e) { $('#btn-copy').textContent = 'Copy failed'; }
  setTimeout(() => { $('#btn-copy').textContent = 'Copy'; }, 1200);
});

// ---------- Local Models app lifecycle (127.0.0.1:3210) ----------
let localStudioBusy = false;

function localStudioBadge(state, data = {}) {
  const el = $('#local-models-status');
  if (!el) return;
  const reason = (data && data.error) || 'unknown error';
  let text = 'Stopped', tone = 'idle';
  if (state === 'starting') { text = 'Starting...'; tone = 'starting'; }
  else if (state === 'running') { text = 'Running on 127.0.0.1:3210'; tone = 'ready'; }
  else if (state === 'error') { text = 'Error: ' + reason; tone = 'error'; }
  el.textContent = text;
  el.className = 'frame-status frame-status-' + tone;
  el.title = state === 'running'
    ? (data.logs || []).slice(-5).join('\n') || 'Upstream answering'
    : reason;
}

async function localStudioAPI(path, method = 'GET') {
  const response = await fetch(path, method === 'POST' ? { method: 'POST' } : undefined);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

function loadLocalStudioFrame() {
  const frame = $('#local-models-frame');
  if (!frame) return;
  const current = frame.getAttribute('src') || '';
  if (current && current !== 'about:blank') return;
  frame.src = '/local-models/?t=' + Date.now();
}

async function refreshLocalStudio() {
  if (localStudioBusy) return;
  try {
    const info = await localStudioAPI('/api/local-studio/status');
    localStudioBadge(info.state, info);
    if (info.running) loadLocalStudioFrame();
  } catch (e) { localStudioBadge('error', { error: e.message }); }
}

const btnReloadStudio = $('#btn-local-models-reload');
if (btnReloadStudio) btnReloadStudio.addEventListener('click', async () => {
  localStudioBusy = true;
  localStudioBadge('starting');
  try {
    let info = await localStudioAPI('/api/local-studio/status');
    if (!info.running) info = await localStudioAPI('/api/local-studio/start', 'POST');
    for (let i = 0; i < 40 && !info.running && info.state !== 'error'; i++) {
      await new Promise(resolve => setTimeout(resolve, 500));
      info = await localStudioAPI('/api/local-studio/status');
    }
    if (info.running) {
      localStudioBadge('running', info);
      const frame = $('#local-models-frame');
      if (frame) frame.src = '/local-models/?t=' + Date.now();
    } else {
      localStudioBadge('error', info);
    }
  } catch (e) {
    localStudioBadge('error', { error: e.message });
  } finally {
    localStudioBusy = false;
  }
});
setInterval(refreshLocalStudio, 3000);
refreshLocalStudio();

loadInfo().then(() => refreshJobs());
setInterval(refreshJob, 900);
