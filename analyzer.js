// Analysis backends. No HTTP concerns here, so an incident trigger can call these directly later.
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const MAX_CHARS_PER_FILE = Number(process.env.VLLM_MAX_CHARS_PER_FILE || 40000);
const BOB_BIN = process.env.BOB_BIN || 'bob';
const TIMEOUT_MS = 5 * 60 * 1000;

const INSTRUCTIONS = `You are a senior SRE doing root-cause analysis. The log files below come from different components of the same system.
Find which component / log file contains the REAL root cause, as opposed to files that only show downstream symptoms.
Reason from timestamps: the earliest causal failure matters more than later cascading errors.

Respond in Markdown with exactly these sections:
## Root cause
One or two sentences, naming the component and the log file.
## Evidence
Bullet list of the key log lines (quote them, with file name and timestamp).
## Timeline
Short ordered list of how the failure propagated across components.
## Other files
For each remaining file: one line saying whether it is a symptom, unrelated, or inconclusive.
## Recommended next steps
Bullet list.

If the logs do not contain enough information, say so and state what is missing. Do not invent log lines.`;

// Keep only a safe basename and make names unique.
function normalizeFiles(files) {
  if (!Array.isArray(files) || files.length === 0) throw new UserError('No files provided.');
  const seen = new Set();
  return files.map((f, i) => {
    let name = String(f?.name ?? `file${i}`).split(/[\\/]/).pop().replace(/[^A-Za-z0-9._-]/g, '_') || `file${i}`;
    while (seen.has(name)) name = `${i}_${name}`;
    seen.add(name);
    return { name, content: String(f?.content ?? '') };
  });
}

export class UserError extends Error {}

export async function analyzeWithBob({ apiKey, files }) {
  if (!apiKey) throw new UserError('Bob API key is required.');
  files = normalizeFiles(files);

  const workspace = await mkdtemp(join(tmpdir(), 'logalyzer-'));
  try {
    await mkdir(join(workspace, 'logs'));
    for (const f of files) await writeFile(join(workspace, 'logs', f.name), f.content);

    const prompt = `${INSTRUCTIONS}\n\nThe log files are:\n${files.map((f) => `- @logs/${f.name}`).join('\n')}\n` +
      'If any file was not fully inlined, read it completely with your file tools before answering.';

    const args = ['run', '--workspace', workspace, '--mode', 'ask', '--format', 'stream-json',
      '--max-turns', '20', '--disable-mcp', '--disable-subagents', '--disable-tool-groups', 'execute',
      '--trust', '--accept-license', prompt];

    const { stdout, stderr, code } = await run(BOB_BIN, args, { cwd: workspace, env: { ...process.env, BOB_API_KEY: apiKey } });
    return { ...parseBobStream(stdout, stderr, code), warnings: [] };
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
}

// stream-json is NDJSON; the final `result` event carries `last_message`.
export function parseBobStream(stdout, stderr = '', code = 0) {
  const events = [];
  for (const line of stdout.split('\n')) {
    try { events.push(JSON.parse(line)); } catch { /* ignore non-JSON lines */ }
  }
  const result = events.findLast((e) => e?.type === 'result');
  const errors = events.filter((e) => e?.type === 'error').map((e) => e.message).filter(Boolean);

  let text = result?.last_message;
  if (text && typeof text !== 'string') text = text.content ?? JSON.stringify(text, null, 2);
  if (!text) {
    // Fallback: last assistant message.
    text = events.findLast((e) => e?.type === 'message' && e.role === 'assistant' && !e.isReasoning)?.content;
  }
  if (!text) {
    const detail = [...errors, stderr.trim().slice(-1000) || stdout.trim().slice(-300)].filter(Boolean).join('\n');
    throw new Error(`Bob returned no result (exit code ${code}).\n${detail}`);
  }
  return { text, stats: result?.stats, notes: errors };
}

export async function analyzeWithVllm({ endpoint, model, token, files }) {
  if (!endpoint) throw new UserError('vLLM endpoint is required.');
  if (!model) throw new UserError('Model name is required for vLLM.');
  files = normalizeFiles(files);

  const warnings = [];
  const body = files.map((f) => {
    let c = f.content;
    if (c.length > MAX_CHARS_PER_FILE) {
      const head = Math.floor(MAX_CHARS_PER_FILE / 4);
      c = `${c.slice(0, head)}\n[... ${c.length - MAX_CHARS_PER_FILE} characters truncated ...]\n${c.slice(-(MAX_CHARS_PER_FILE - head))}`;
      warnings.push(`${f.name} was truncated to ${MAX_CHARS_PER_FILE} characters (head + tail kept).`);
    }
    return `=== FILE: ${f.name} ===\n${c}\n=== END FILE: ${f.name} ===`;
  }).join('\n\n');

  let url = endpoint.trim().replace(/\/+$/, '');
  if (!/\/chat\/completions$/.test(url)) url += '/chat/completions';

  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({
        model,
        temperature: 0.1,
        messages: [{ role: 'system', content: INSTRUCTIONS }, { role: 'user', content: `Log files:\n\n${body}` }],
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (e) {
    throw new Error(`Could not reach vLLM at ${url}: ${e.cause?.message || e.message}`);
  }
  const raw = await res.text();
  if (!res.ok) throw new Error(`vLLM returned HTTP ${res.status}: ${raw.slice(0, 1000)}`);
  let json;
  try { json = JSON.parse(raw); } catch { throw new Error(`vLLM returned non-JSON: ${raw.slice(0, 500)}`); }
  const text = json.choices?.[0]?.message?.content;
  if (!text) throw new Error(`vLLM response had no message content: ${raw.slice(0, 500)}`);
  return { text, stats: json.usage, warnings };
}

function run(cmd, args, opts) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { ...opts, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('Bob timed out after 5 minutes.')); }, TIMEOUT_MS);
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', (e) => { clearTimeout(timer); reject(new Error(e.code === 'ENOENT' ? `Bob CLI not found ("${cmd}"). Install Bob Shell or set BOB_BIN.` : e.message)); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ stdout, stderr, code }); });
  });
}
