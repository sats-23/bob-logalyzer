import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { analyzeWithBob, analyzeWithVllm, UserError } from './analyzer.js';

const PORT = Number(process.env.PORT || 3000);
const MAX_BODY = 50 * 1024 * 1024;

const routes = { '/api/analyze/bob': analyzeWithBob, '/api/analyze/vllm': analyzeWithVllm };

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(new UserError('Upload too large (50 MB max).')); req.destroy(); }
      else chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(new UserError('Invalid JSON body.')); }
    });
    req.on('error', reject);
  });
}

const send = (res, status, type, body) => { res.writeHead(status, { 'Content-Type': type }); res.end(body); };

export const server = http.createServer(async (req, res) => {
  const path = new URL(req.url, 'http://x').pathname;
  try {
    if (req.method === 'GET' && path === '/') {
      return send(res, 200, 'text/html; charset=utf-8', await readFile(new URL('./public/index.html', import.meta.url)));
    }
    if (req.method === 'POST' && routes[path]) {
      const result = await routes[path](await readJson(req));
      return send(res, 200, 'application/json', JSON.stringify(result));
    }
    send(res, 404, 'text/plain', 'Not found');
  } catch (e) {
    // Never log request bodies: they contain credentials and logs.
    send(res, e instanceof UserError ? 400 : 502, 'application/json', JSON.stringify({ error: e.message }));
  }
});

if (import.meta.url === `file://${process.argv[1]}`) {
  const HOST = process.env.HOST || '127.0.0.1';
  server.listen(PORT, HOST, () => console.log(`Log analyzer: http://${HOST}:${PORT}`));
}
