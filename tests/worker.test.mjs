// Worker key-resolution + CORS tests (no dependencies, no real Gemini call).
// Run by `npm test` after the agents test. Stubs global fetch so the
// Gemini call never leaves the process, and drives the worker's fetch
// handler directly with mock Requests and env objects.
//
// The worker source is ESM (`export default`) while the repo package is
// CommonJS, so it is loaded via a temp .mjs copy outside the repo.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmpPath = path.join(os.tmpdir(), 'msk-worker-under-test-' + process.pid + '.mjs');
fs.copyFileSync(path.join(root, 'worker', 'src', 'index.js'), tmpPath);
const worker = (await import(pathToFileURL(tmpPath).href)).default;
fs.unlinkSync(tmpPath);

let fails = 0;
function check(name, ok, extra) {
  if (ok) console.log('PASS — ' + name);
  else { fails++; console.log('FAIL — ' + name + (extra ? ' (' + extra + ')' : '')); }
}

const seenKeys = [];
const seenUrls = [];
let fetchBehaviour = null; // optional (url) => Response, set by individual checks
const realFetch = globalThis.fetch;
function geminiOk() {
  return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: '{"answer":"A","reason":"curriculum supports it","confidence":90}' }] } }] }), { status: 200, headers: { 'content-type': 'application/json' } });
}
function gemini404(model) {
  return new Response(JSON.stringify({ error: { code: 404, message: 'models/' + model + ' is not found for API version v1beta, or is not supported for generateContent', status: 'NOT_FOUND' } }), { status: 404, headers: { 'content-type': 'application/json' } });
}
globalThis.fetch = async (url) => {
  seenUrls.push(String(url));
  seenKeys.push(new URL(url).searchParams.get('key'));
  if (fetchBehaviour) return fetchBehaviour(url);
  return geminiOk();
};

async function runSolver({ env = {}, headers = {}, body = {} } = {}) {
  const req = new Request('http://localhost/run/solver', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const res = await worker.fetch(req, env);
  return { status: res.status, json: await res.json() };
}

// 1. env secret works with no body key and no header.
seenKeys.length = 0;
let r = await runSolver({ env: { GEMINI_API_KEY: 'env-key-123' }, body: { input: { question: 'Q?' } } });
check('env GEMINI_API_KEY works with no body key', r.status === 200 && r.json.decision === 'ok' && r.json.confidence === 90, 'status=' + r.status);
check('env key is the one sent to Gemini', seenKeys[0] === 'env-key-123', String(seenKeys[0]));

// 2. header key works with no body key and no env.
seenKeys.length = 0;
r = await runSolver({ headers: { 'x-gemini-key': 'header-key-456' }, body: { input: { question: 'Q?' } } });
check('x-gemini-key header works with no body key', r.status === 200 && r.json.decision === 'ok', 'status=' + r.status);
check('header key is the one sent to Gemini', seenKeys[0] === 'header-key-456', String(seenKeys[0]));

// 3. body key still works and wins over header and env.
seenKeys.length = 0;
r = await runSolver({ env: { GEMINI_API_KEY: 'env-key-123' }, headers: { 'x-gemini-key': 'header-key-456' }, body: { input: { question: 'Q?' }, apiKey: 'body-key-789' } });
check('body apiKey still works', r.status === 200 && r.json.decision === 'ok', 'status=' + r.status);
check('body key wins over header and env', seenKeys[0] === 'body-key-789', String(seenKeys[0]));

// 4. no key anywhere still returns 503 NO_API_KEY and never calls Gemini.
seenKeys.length = 0;
r = await runSolver({ body: { input: { question: 'Q?' } } });
check('no key at all returns 503 NO_API_KEY', r.status === 503 && r.json.error === 'NO_API_KEY', 'status=' + r.status);
check('no key means no Gemini call', seenKeys.length === 0, String(seenKeys.length));

// 5. general-reviewer still needs no key (it is Muse, no model call).
const briefReq = new Request('http://localhost/run/general-reviewer', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ input: { question: {}, decisions: [] } }) });
const briefRes = await worker.fetch(briefReq, {});
check('general-reviewer works with no key', briefRes.status === 200, 'status=' + briefRes.status);

// 6. CORS: the site origin gets the allow headers on every response
// (including preflight and errors); any other origin gets none.
const SITE_ORIGIN = 'https://ahmedhussien123.github.io';
async function callWorker({ method = 'GET', path = '/', origin = '', body = null } = {}) {
  const headers = { ...(origin ? { origin } : {}) };
  if (body !== null) headers['content-type'] = 'application/json';
  const req = new Request('http://localhost' + path, {
    method,
    headers,
    body: body === null ? undefined : JSON.stringify(body),
  });
  const res = await worker.fetch(req, {});
  const text = await res.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch (e) { parsed = null; }
  return { status: res.status, headers: res.headers, json: parsed };
}

let c = await callWorker({ method: 'OPTIONS', path: '/run/solver', origin: SITE_ORIGIN });
check('CORS preflight from the site origin returns 204', c.status === 204, 'status=' + c.status);
check('CORS preflight allows the site origin', c.headers.get('access-control-allow-origin') === SITE_ORIGIN, String(c.headers.get('access-control-allow-origin')));
check('CORS preflight allows POST and OPTIONS', (c.headers.get('access-control-allow-methods') || '').indexOf('POST') !== -1 && (c.headers.get('access-control-allow-methods') || '').indexOf('OPTIONS') !== -1, String(c.headers.get('access-control-allow-methods')));
check('CORS preflight allows Content-Type and x-gemini-key', (c.headers.get('access-control-allow-headers') || '').indexOf('x-gemini-key') !== -1, String(c.headers.get('access-control-allow-headers')));
c = await callWorker({ method: 'OPTIONS', path: '/run/solver', origin: 'https://evil.example' });
check('CORS preflight from another origin gets no allow header', c.headers.get('access-control-allow-origin') === null, String(c.headers.get('access-control-allow-origin')));
c = await callWorker({ method: 'GET', path: '/', origin: SITE_ORIGIN });
check('GET / from the site origin carries the CORS header', c.headers.get('access-control-allow-origin') === SITE_ORIGIN, String(c.headers.get('access-control-allow-origin')));
c = await callWorker({ method: 'GET', path: '/', origin: 'https://evil.example' });
check('GET / from another origin carries no CORS header', c.headers.get('access-control-allow-origin') === null, String(c.headers.get('access-control-allow-origin')));
c = await callWorker({ method: 'GET', path: '/nope', origin: SITE_ORIGIN });
check('404 from the site origin still carries the CORS header', c.status === 404 && c.headers.get('access-control-allow-origin') === SITE_ORIGIN, 'status=' + c.status);
c = await callWorker({ method: 'POST', path: '/run/solver', origin: SITE_ORIGIN, body: { input: { question: 'Q?' } } });
check('503 NO_API_KEY from the site origin still carries the CORS header', c.status === 503 && c.json && c.json.error === 'NO_API_KEY' && c.headers.get('access-control-allow-origin') === SITE_ORIGIN, 'status=' + c.status);

// 7. Gemini model: primary is gemini-3.5-flash (never the retired
// gemini-2.0-flash); a 404 falls back to gemini-3.5-flash-lite; the full
// Gemini error body surfaces in MODEL_ERROR, not just the status.
seenUrls.length = 0;
r = await runSolver({ env: { GEMINI_API_KEY: 'env-key-123' }, body: { input: { question: 'Q?' } } });
check('Gemini is called with gemini-3.5-flash, not gemini-2.0-flash', seenUrls[0].indexOf('models/gemini-3.5-flash:generateContent') !== -1 && seenUrls[0].indexOf('gemini-2.0-flash') === -1, String(seenUrls[0]));

// 404 on the primary retries once with the fallback and still succeeds.
fetchBehaviour = (url) => String(url).indexOf('gemini-3.5-flash:generateContent') !== -1 ? gemini404('gemini-3.5-flash') : geminiOk();
seenUrls.length = 0;
r = await runSolver({ env: { GEMINI_API_KEY: 'env-key-123' }, body: { input: { question: 'Q?' } } });
check('404 on the primary model retries with gemini-3.5-flash-lite and succeeds', r.status === 200 && r.json.decision === 'ok', 'status=' + r.status);
check('fallback URL was actually called', seenUrls.some((u) => u.indexOf('models/gemini-3.5-flash-lite:generateContent') !== -1), seenUrls.join(' | '));
fetchBehaviour = null;

// 404 on both models: MODEL_ERROR 502 whose detail carries the full
// Gemini error body (model name + message), not just the status.
fetchBehaviour = (url) => gemini404(String(url).indexOf('gemini-3.5-flash-lite') !== -1 ? 'gemini-3.5-flash-lite' : 'gemini-3.5-flash');
r = await runSolver({ env: { GEMINI_API_KEY: 'env-key-123' }, body: { input: { question: 'Q?' } } });
check('404 on both models returns 502 MODEL_ERROR', r.status === 502 && r.json.error === 'MODEL_ERROR', 'status=' + r.status);
check('MODEL_ERROR detail carries the full Gemini error body', (r.json.detail || '').indexOf('models/gemini-3.5-flash is not found') !== -1 && (r.json.detail || '').indexOf('gemini-3.5-flash-lite') !== -1, String(r.json.detail).slice(0, 200));
fetchBehaviour = null;

// A non-404 error (e.g. 400 bad key) is not retried: one call, full body shown.
let badKeyCalls = 0;
fetchBehaviour = () => { badKeyCalls++; return new Response(JSON.stringify({ error: { code: 400, message: 'API key not valid. Please pass a valid API key.', status: 'INVALID_ARGUMENT' } }), { status: 400, headers: { 'content-type': 'application/json' } }); };
r = await runSolver({ env: { GEMINI_API_KEY: 'bad-key' }, body: { input: { question: 'Q?' } } });
check('400 from Gemini is not retried and surfaces the full body', badKeyCalls === 1 && r.status === 502 && (r.json.detail || '').indexOf('API key not valid') !== -1, 'calls=' + badKeyCalls + ' status=' + r.status);
fetchBehaviour = null;

globalThis.fetch = realFetch;
console.log('TOTAL: worker key-resolution checks, ' + fails + ' failed');
process.exit(fails ? 1 : 0);
