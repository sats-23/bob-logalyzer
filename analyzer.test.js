import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { writeFile, chmod, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const files = [
  { name: 'db.log', content: '10:00:01 FATAL disk full' },
  { name: 'api.log', content: '10:00:05 ERROR db timeout' },
];

// Fake `bob`: prints the API key presence, lists the files it was given, emits stream-json.
const fakeDir = await mkdtemp(join(tmpdir(), 'fakebob-'));
const fakeBob = join(fakeDir, 'bob');
await writeFile(fakeBob, `#!/usr/bin/env bash
[ "$BOB_API_KEY" = "secret-key" ] || { echo '{"type":"error","severity":"fatal","message":"bad key"}'; exit 1; }
files=$(ls logs | tr '\\n' ',')
echo "{\\"type\\":\\"result\\",\\"status\\":\\"success\\",\\"stats\\":{\\"turns\\":1},\\"last_message\\":\\"## Root cause\\\\nfiles=$files\\"}"
`);
await chmod(fakeBob, 0o755);
process.env.BOB_BIN = fakeBob;

const { analyzeWithBob, analyzeWithVllm, parseBobOutput, UserError } = await import('./analyzer.js');
const { server } = await import('./server.js');

test('bob: runs CLI with key and files staged in workspace', async () => {
  const r = await analyzeWithBob({ apiKey: 'secret-key', files });
  assert.match(r.text, /files=api\.log,db\.log,/);
  assert.deepEqual(r.stats, { turns: 1 });
});

test('bob: missing key is a user error; wrong key surfaces CLI error', async () => {
  await assert.rejects(analyzeWithBob({ apiKey: '', files }), UserError);
  await assert.rejects(analyzeWithBob({ apiKey: 'nope', files }), /bad key/);
});

test('bob: file names are sanitized (no path traversal)', async () => {
  const r = await analyzeWithBob({ apiKey: 'secret-key', files: [{ name: '../../etc/passwd', content: 'x' }] });
  assert.match(r.text, /files=passwd,/);
});

test('parseBobOutput returns the full last_message and rejects missing results', () => {
  const out = 'noise\n{"type":"result","status":"success","stats":{},"last_message":"full\\nanalysis"}\n';
  assert.equal(parseBobOutput(out).text, 'full\nanalysis');
  assert.throws(() => parseBobOutput('{"type":"message","role":"assistant","content":"chunk"}'), /no result/);
  assert.throws(() => parseBobOutput('', 'boom', 1), /no result/);
});

function fakeVllm(handler) {
  return new Promise((resolve) => {
    const s = http.createServer(handler).listen(0, '127.0.0.1', () => resolve(s));
  });
}

test('vllm: posts chat completion with bearer token, truncates big files', async () => {
  let seen;
  const s = await fakeVllm((req, res) => {
    let b = ''; req.on('data', (c) => (b += c));
    req.on('end', () => {
      seen = { url: req.url, auth: req.headers.authorization, body: JSON.parse(b) };
      res.end(JSON.stringify({ choices: [{ message: { content: '## Root cause\ndb' } }], usage: { total_tokens: 5 } }));
    });
  });
  const base = `http://127.0.0.1:${s.address().port}/v1`;
  const big = { name: 'big.log', content: 'x'.repeat(100000) };
  const r = await analyzeWithVllm({ endpoint: base, model: 'm', token: 'tok', files: [...files, big] });
  s.close();
  assert.equal(seen.url, '/v1/chat/completions');
  assert.equal(seen.auth, 'Bearer tok');
  assert.equal(seen.body.model, 'm');
  assert.match(seen.body.messages[1].content, /=== FILE: db\.log ===/);
  assert.match(r.text, /Root cause/);
  assert.equal(r.warnings.length, 1);
  assert.match(r.warnings[0], /big\.log/);
});

test('vllm: no token means no Authorization header; HTTP errors surface', async () => {
  let auth = 'unset';
  const s = await fakeVllm((req, res) => { auth = req.headers.authorization; res.statusCode = 401; res.end('unauthorized'); });
  const base = `http://127.0.0.1:${s.address().port}/v1/chat/completions`;
  await assert.rejects(analyzeWithVllm({ endpoint: base, model: 'm', files }), /HTTP 401/);
  s.close();
  assert.equal(auth, undefined);
});

test('vllm: validates inputs', async () => {
  await assert.rejects(analyzeWithVllm({ endpoint: '', model: 'm', files }), UserError);
  await assert.rejects(analyzeWithVllm({ endpoint: 'http://x', model: '', files }), UserError);
  await assert.rejects(analyzeWithVllm({ endpoint: 'http://x', model: 'm', files: [] }), UserError);
});

test('http: serves UI and API returns 400 on bad input, 200 on success', async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const page = await fetch(base + '/');
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Option 1: Bob/);

  const bad = await fetch(base + '/api/analyze/bob', { method: 'POST', body: JSON.stringify({ files }) });
  assert.equal(bad.status, 400);

  const ok = await fetch(base + '/api/analyze/bob', { method: 'POST', body: JSON.stringify({ apiKey: 'secret-key', files }) });
  assert.equal(ok.status, 200);
  assert.match((await ok.json()).text, /Root cause/);
  server.close();
});
