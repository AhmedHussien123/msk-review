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
  return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: '{"answer":"A","reason":"curriculum supports it","confidence":90}' }] } }], usageMetadata: { promptTokenCount: 147, candidatesTokenCount: 77, totalTokenCount: 520, thoughtsTokenCount: 296 } }), { status: 200, headers: { 'content-type': 'application/json' } });
}
function geminiOkNoUsage() {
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

async function runSolver({ env = {}, headers = {}, body = {}, ip = '127.0.0.1', noToken = false, noTokenEnv = false } = {}) {
  const fullEnv = noTokenEnv ? env : { WORKER_TOKEN: 'test-worker-token', ...env };
  const fullHeaders = { 'content-type': 'application/json', 'cf-connecting-ip': ip, ...(noToken ? {} : { 'x-worker-token': 'test-worker-token' }), ...headers };
  const req = new Request('http://localhost/run/solver', {
    method: 'POST',
    headers: fullHeaders,
    body: JSON.stringify(body),
  });
  const res = await worker.fetch(req, fullEnv);
  return { status: res.status, json: await res.json() };
}

// 1. env secret works with no body key and no header.
seenKeys.length = 0;
let r = await runSolver({ env: { GEMINI_API_KEY: 'env-key-123' }, body: { input: { question: 'Q?' } } });
check('env GEMINI_API_KEY works with no body key', r.status === 200 && r.json.decision === 'ok' && r.json.confidence === 90, 'status=' + r.status);
check('env key is the one sent to Gemini', seenKeys[0] === 'env-key-123', String(seenKeys[0]));

// 1b. Run trace (Phase 1): the /run response carries provider, the
// model actually used, server-side time, and token counts from Gemini
// usageMetadata — so the site can log the full trace.
check('run response carries provider gemini', r.json.provider === 'gemini', String(r.json.provider));
check('run response carries the model actually used', r.json.model === 'gemini-3.5-flash', String(r.json.model));
check('run response carries serverMs as a number', typeof r.json.serverMs === 'number' && r.json.serverMs >= 0, String(r.json.serverMs));
check('run response maps usageMetadata to prompt/completion/total/thoughts/cached', r.json.usage && r.json.usage.prompt === 147 && r.json.usage.completion === 77 && r.json.usage.total === 520 && r.json.usage.thoughts === 296 && r.json.usage.cached === null, JSON.stringify(r.json.usage));
check('usage total counts thoughts: total - (prompt + completion) equals thoughts', r.json.usage && (r.json.usage.total - r.json.usage.prompt - r.json.usage.completion) === r.json.usage.thoughts, JSON.stringify(r.json.usage));
fetchBehaviour = () => geminiOkNoUsage();
r = await runSolver({ env: { GEMINI_API_KEY: 'env-key-123' }, body: { input: { question: 'Q?' } } });
check('run response carries usage null when Gemini omits usageMetadata', r.status === 200 && r.json.usage === null, JSON.stringify(r.json.usage));
fetchBehaviour = null;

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

// 5. general-reviewer still needs no Gemini key (it is Muse, no model call)
// — but it still needs the worker token, like every /run call.
const briefReq = new Request('http://localhost/run/general-reviewer', { method: 'POST', headers: { 'content-type': 'application/json', 'x-worker-token': 'test-worker-token', 'cf-connecting-ip': '127.0.0.2' }, body: JSON.stringify({ input: { question: {}, decisions: [] } }) });
const briefRes = await worker.fetch(briefReq, { WORKER_TOKEN: 'test-worker-token' });
check('general-reviewer works with no Gemini key (worker token still required)', briefRes.status === 200, 'status=' + briefRes.status);
const briefJson = await briefRes.json();
check('general-reviewer trace: provider gemini, model null, usage null, serverMs present', briefJson.provider === 'gemini' && briefJson.model === null && briefJson.usage === null && typeof briefJson.serverMs === 'number' && briefJson.serverMs >= 0, JSON.stringify({ provider: briefJson.provider, model: briefJson.model, usage: briefJson.usage, serverMs: briefJson.serverMs }));

// 6. CORS: the site origin gets the allow headers on every response
// (including preflight and errors); any other origin gets none.
const SITE_ORIGIN = 'https://ahmedhussien123.github.io';
async function callWorker({ method = 'GET', path = '/', origin = '', body = null, env = null } = {}) {
  const headers = { ...(origin ? { origin } : {}) };
  if (body !== null) headers['content-type'] = 'application/json';
  const fullEnv = env || {};
  if (method === 'POST' && path.indexOf('/run/') === 0) {
    headers['x-worker-token'] = 'test-worker-token';
    fullEnv.WORKER_TOKEN = 'test-worker-token';
  }
  const req = new Request('http://localhost' + path, {
    method,
    headers,
    body: body === null ? undefined : JSON.stringify(body),
  });
  const res = await worker.fetch(req, fullEnv);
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
check('CORS preflight allows the x-worker-token header', (c.headers.get('access-control-allow-headers') || '').indexOf('x-worker-token') !== -1, String(c.headers.get('access-control-allow-headers')));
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
check('fallback run reports the fallback model actually used', r.json.model === 'gemini-3.5-flash-lite', String(r.json.model));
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

// 8. Run-token auth + rate limit: /run requires the shared secret, and
// each IP gets 30 calls per minute. Auth runs before the rate limit,
// so rejected calls do not fill the bucket.
seenKeys.length = 0;
r = await runSolver({ env: { GEMINI_API_KEY: 'env-key-123' }, headers: { 'x-worker-token': 'wrong-token' }, body: { input: { question: 'Q?' } } });
check('wrong worker token returns 401 UNAUTHORIZED', r.status === 401 && r.json.error === 'UNAUTHORIZED', 'status=' + r.status);
check('wrong worker token never calls Gemini', seenKeys.length === 0, String(seenKeys.length));
r = await runSolver({ env: { GEMINI_API_KEY: 'env-key-123' }, noToken: true, body: { input: { question: 'Q?' } } });
check('missing worker token returns 401 UNAUTHORIZED', r.status === 401 && r.json.error === 'UNAUTHORIZED', 'status=' + r.status);
r = await runSolver({ env: { GEMINI_API_KEY: 'env-key-123' }, noTokenEnv: true, noToken: true, body: { input: { question: 'Q?' } } });
check('no WORKER_TOKEN configured returns 503 WORKER_TOKEN_NOT_SET', r.status === 503 && r.json.error === 'WORKER_TOKEN_NOT_SET', 'status=' + r.status);
r = await runSolver({ env: { GEMINI_API_KEY: 'env-key-123' }, body: { input: { question: 'Q?' } } });
check('right worker token still runs the agent', r.status === 200 && r.json.decision === 'ok', 'status=' + r.status);

// Second token: WORKER_TOKEN_2 also passes, and the first token keeps
// working alongside it. Either token alone opens /run.
r = await runSolver({ env: { GEMINI_API_KEY: 'env-key-123', WORKER_TOKEN_2: 'second-token' }, headers: { 'x-worker-token': 'second-token' }, body: { input: { question: 'Q?' } } });
check('WORKER_TOKEN_2 also passes', r.status === 200 && r.json.decision === 'ok', 'status=' + r.status);
r = await runSolver({ env: { GEMINI_API_KEY: 'env-key-123', WORKER_TOKEN_2: 'second-token' }, body: { input: { question: 'Q?' } } });
check('first token still works when a second token is set', r.status === 200 && r.json.decision === 'ok', 'status=' + r.status);
r = await runSolver({ env: { GEMINI_API_KEY: 'env-key-123', WORKER_TOKEN_2: 'only-second' }, noTokenEnv: true, headers: { 'x-worker-token': 'only-second' }, body: { input: { question: 'Q?' } } });
check('WORKER_TOKEN_2 alone (no WORKER_TOKEN) still opens /run', r.status === 200 && r.json.decision === 'ok', 'status=' + r.status);

// Rate limit: 30 calls per minute per IP, the 31st is 429.
let burst = null;
for (let i = 0; i < 31; i++) {
  burst = await runSolver({ env: { GEMINI_API_KEY: 'env-key-123' }, body: { input: { question: 'Q?' } }, ip: '10.20.30.40' });
}
check('31st /run call from one IP in a minute returns 429 RATE_LIMITED', burst.status === 429 && burst.json.error === 'RATE_LIMITED', 'status=' + burst.status);

globalThis.fetch = realFetch;
console.log('TOTAL: worker key-resolution checks, ' + fails + ' failed');
process.exit(fails ? 1 : 0);
