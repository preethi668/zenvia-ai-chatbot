'use strict';
/* Zenvia server: serves the chatbot page and forwards chat requests to Google Gemini.
   The Gemini key is read ONLY from the GOOGLE_API_KEY environment variable and is never sent to the browser. */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');

/* Minimal .env loader for local use (real environment variables always win). Never prints values. */
try {
  fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split(/\r?\n/).forEach(l => {
    const m = l.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/i);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  });
} catch (e) { /* no .env file: fine in production */ }

const PORT = +process.env.PORT || 3000;
const UPSTREAM = (process.env.GEMINI_BASE_URL || 'https://generativelanguage.googleapis.com/v1beta/openai').replace(/\/+$/, '') + '/chat/completions';
const RATE_PER_MIN = +process.env.RATE_LIMIT_PER_MIN || 30;
const MAX_BODY = 200 * 1024;
const TRUST_PROXY = process.env.TRUST_PROXY === '1';
const INDEX = path.join(__dirname, 'index.html');
const keyOf = () => (process.env.GOOGLE_API_KEY || '').trim();

const hits = new Map(); /* ip -> timestamps (simple in-memory rate limit so strangers cannot burn your quota) */
function limited(ip) {
  const now = Date.now(), a = (hits.get(ip) || []).filter(t => now - t < 60000);
  a.push(now); hits.set(ip, a);
  if (hits.size > 5000) for (const [k, v] of hits) if (!v.some(t => now - t < 60000)) hits.delete(k);
  return a.length > RATE_PER_MIN;
}
const send = (res, code, obj) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); };
const fail = (res, code, message) => send(res, code, { error: { message } });

async function chat(req, res) {
  const ip = (TRUST_PROXY && (req.headers['x-forwarded-for'] || '').split(',')[0].trim()) || req.socket.remoteAddress || '?';
  const origin = req.headers.origin;
  if (origin) { /* same-origin only, unless ALLOWED_ORIGIN is set */
    let ok = false; try { ok = new URL(origin).host === req.headers.host || origin === process.env.ALLOWED_ORIGIN; } catch (e) {}
    if (!ok) return fail(res, 403, 'Origin not allowed.');
  }
  if (!keyOf()) return fail(res, 503, 'The assistant is not configured yet. Please contact the site administrator.');
  if (limited(ip)) return fail(res, 429, 'Too many requests. Please wait a moment and try again.');

  let raw = '', size = 0;
  for await (const chunk of req) { size += chunk.length; if (size > MAX_BODY) return fail(res, 413, 'Request too large.'); raw += chunk; }
  let b; try { b = JSON.parse(raw); } catch (e) { return fail(res, 400, 'Invalid JSON.'); }
  if (!b || typeof b.model !== 'string' || !/^(models\/)?(gemini|gemma)[\w.\-]*$/i.test(b.model) || !Array.isArray(b.messages) || !b.messages.length || b.messages.length > 100)
    return fail(res, 400, 'Invalid request.');

  const body = { model: b.model.replace(/^models\//, ''), messages: b.messages, max_tokens: Math.min(+b.max_tokens || 1000, 4000), stream: !!b.stream };
  if (typeof b.reasoning_effort === 'string') body.reasoning_effort = b.reasoning_effort;

  const ac = new AbortController();
  res.on('close', () => { if (!res.writableEnded) ac.abort(); }); /* user pressed Stop or left the page */
  let up;
  try {
    up = await fetch(UPSTREAM, { method: 'POST', signal: ac.signal, headers: { 'content-type': 'application/json', authorization: 'Bearer ' + keyOf() }, body: JSON.stringify(body) });
  } catch (e) { if (ac.signal.aborted) return; return fail(res, 502, 'Could not reach Google Gemini from the server.'); }

  /* Status codes pass straight through so the page's existing retry / backup-model logic keeps working. */
  res.writeHead(up.status, { 'content-type': up.headers.get('content-type') || 'application/json', 'cache-control': 'no-store', 'x-accel-buffering': 'no' });
  if (!up.body) return res.end();
  Readable.fromWeb(up.body).on('error', () => res.end()).pipe(res);
}

http.createServer((req, res) => {
  const p = (req.url || '/').split('?')[0];
  res.setHeader('x-content-type-options', 'nosniff');
  if (p === '/api/chat') {
    if (req.method !== 'POST') return fail(res, 405, 'Use POST.');
    return chat(req, res).catch(() => { if (!res.headersSent) fail(res, 500, 'Server error.'); else res.end(); });
  }
  if (p === '/api/health') return send(res, 200, { ok: true, configured: !!keyOf() }); /* never returns the key */
  if (p === '/' || p === '/index.html') {
    return fs.readFile(INDEX, (e, d) => { if (e) return fail(res, 500, 'Page missing.'); res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' }); res.end(d); });
  }
  fail(res, 404, 'Not found.'); /* nothing else (server.js, .env, …) is ever served */
}).listen(PORT, () => {
  console.log('Zenvia running on port ' + PORT);
  console.log(keyOf() ? 'GOOGLE_API_KEY: set' : 'WARNING: GOOGLE_API_KEY is not set. Chat will return "not configured" until you add it.');
});
