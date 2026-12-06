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
const seenBodies = []; // model request bodies, so checks can read the prompt sent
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
globalThis.fetch = async (url, init) => {
  seenUrls.push(String(url));
  seenKeys.push(new URL(url).searchParams.get('key'));
  if (init && init.body) seenBodies.push(String(init.body));
  if (fetchBehaviour) return fetchBehaviour(url, init);
  return geminiOk();
};

// Mock KV for the cost guard: the worker fails closed without a KV
// binding, so every /run env in these tests carries one. A fresh mock
// per call unless the caller passes its own MSK_GUARD_KV (shared
// across calls for cap/count tests) or noKv: true (guard-store tests).
function mockKv() {
  const store = new Map();
  return {
    _store: store,
    get: async (k) => { const v = store.get(k); return v === undefined ? null : v; },
    put: async (k, v) => { store.set(k, String(v)); },
    delete: async (k) => { store.delete(k); }
  };
}

async function runAgent(agentId, { env = {}, headers = {}, body = {}, ip = '127.0.0.1', noToken = false, noTokenEnv = false, noKv = false } = {}) {
  const fullEnv = noTokenEnv ? { ...(noKv ? {} : { MSK_GUARD_KV: mockKv() }), ...env } : { WORKER_TOKEN: 'test-worker-token', ...(noKv ? {} : { MSK_GUARD_KV: mockKv() }), ...env };
  const fullHeaders = { 'content-type': 'application/json', 'cf-connecting-ip': ip, ...(noToken ? {} : { 'x-worker-token': 'test-worker-token' }), ...headers };
  const req = new Request('http://localhost/run/' + agentId, {
    method: 'POST',
    headers: fullHeaders,
    body: JSON.stringify(body),
  });
  const res = await worker.fetch(req, fullEnv);
  return { status: res.status, json: await res.json() };
}

async function runSolver(opts = {}) {
  return runAgent('solver', opts);
}

// A Gemini response whose model text is the given JSON (for routing
// checks), and the same for the OpenAI-compatible path.
function geminiText(text) {
  return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: text }] } }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 10, totalTokenCount: 20 } }), { status: 200, headers: { 'content-type': 'application/json' } });
}
function openAiText(text) {
  return new Response(JSON.stringify({ choices: [{ message: { content: text } }], usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } }), { status: 200, headers: { 'content-type': 'application/json' } });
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
check('run response carries the model actually used', r.json.model === 'gemini-3.6-flash', String(r.json.model));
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
async function callWorker({ method = 'GET', path = '/', origin = '', body = null, env = null, noToken = false, noKv = false } = {}) {
  const headers = { ...(origin ? { origin } : {}) };
  if (body !== null) headers['content-type'] = 'application/json';
  const fullEnv = { ...(noKv ? {} : { MSK_GUARD_KV: mockKv() }), ...(env || {}) };
  if ((method === 'POST' && path.indexOf('/run/') === 0) || path.indexOf('/guard/') === 0 || path.indexOf('/batch/') === 0) {
    if (!noToken) headers['x-worker-token'] = 'test-worker-token';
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

// 7. Gemini model: primary is gemini-3.6-flash (verified 2026-12-04
// against Google's models page — there is no plain gemini-3.5-flash
// endpoint, and Google's own quota error for our 3.5-flash calls named
// gemini-3.6-flash), never the retired gemini-2.0-flash; a 404 falls
// back to gemini-3.5-flash-lite; the full Gemini error body surfaces
// in MODEL_ERROR, not just the status.
seenUrls.length = 0;
r = await runSolver({ env: { GEMINI_API_KEY: 'env-key-123' }, body: { input: { question: 'Q?' } } });
check('Gemini is called with gemini-3.6-flash, not gemini-2.0-flash', seenUrls[0].indexOf('models/gemini-3.6-flash:generateContent') !== -1 && seenUrls[0].indexOf('gemini-2.0-flash') === -1, String(seenUrls[0]));

// 404 on the primary retries once with the fallback and still succeeds.
fetchBehaviour = (url) => String(url).indexOf('gemini-3.6-flash:generateContent') !== -1 ? gemini404('gemini-3.6-flash') : geminiOk();
seenUrls.length = 0;
r = await runSolver({ env: { GEMINI_API_KEY: 'env-key-123' }, body: { input: { question: 'Q?' } } });
check('404 on the primary model retries with gemini-3.5-flash-lite and succeeds', r.status === 200 && r.json.decision === 'ok', 'status=' + r.status);
check('fallback run reports the fallback model actually used', r.json.model === 'gemini-3.5-flash-lite', String(r.json.model));
check('fallback URL was actually called', seenUrls.some((u) => u.indexOf('models/gemini-3.5-flash-lite:generateContent') !== -1), seenUrls.join(' | '));
fetchBehaviour = null;

// 404 on both models: MODEL_ERROR 502 whose detail carries the full
// Gemini error body (model name + message), not just the status.
fetchBehaviour = (url) => gemini404(String(url).indexOf('gemini-3.5-flash-lite') !== -1 ? 'gemini-3.5-flash-lite' : 'gemini-3.6-flash');
r = await runSolver({ env: { GEMINI_API_KEY: 'env-key-123' }, body: { input: { question: 'Q?' } } });
check('404 on both models returns 502 MODEL_ERROR', r.status === 502 && r.json.error === 'MODEL_ERROR', 'status=' + r.status);
check('MODEL_ERROR detail carries the full Gemini error body', (r.json.detail || '').indexOf('models/gemini-3.6-flash is not found') !== -1 && (r.json.detail || '').indexOf('gemini-3.5-flash-lite') !== -1, String(r.json.detail).slice(0, 200));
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

// 9. Multi-provider (Phase 2): Groq + OpenRouter via the shared
// OpenAI-compatible path, failover on 429, lite fallback on 429.
function openAiOk(answer) {
  return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ answer: answer || 'A', reason: 'curriculum supports it', confidence: 90 }) } }], usage: { prompt_tokens: 120, completion_tokens: 60, total_tokens: 180 } }), { status: 200, headers: { 'content-type': 'application/json' } });
}
function openAi429() {
  return new Response(JSON.stringify({ error: { message: 'Rate limit exceeded', type: 'rate_limit_error', code: 'rate_limit_exceeded' } }), { status: 429, headers: { 'content-type': 'application/json' } });
}
function gemini429() {
  return new Response(JSON.stringify({ error: { code: 429, message: 'Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 20, model: gemini-3.6-flash', status: 'RESOURCE_EXHAUSTED' } }), { status: 429, headers: { 'content-type': 'application/json' } });
}
function openRouterModels() {
  return new Response(JSON.stringify({ data: [
    { id: 'google/gemma-4-31b-it:free', pricing: { prompt: '0', completion: '0' } },
    { id: 'nvidia/nemotron-3.5-lightning:free', pricing: { prompt: '0', completion: '0' } },
    { id: 'openai/gpt-oss-120b', pricing: { prompt: '0.15', completion: '0.60' } }
  ] }), { status: 200, headers: { 'content-type': 'application/json' } });
}

// Groq, forced: one OpenAI-compatible call, provider + model reported,
// usage mapped from prompt/completion/total tokens, no Gemini call.
fetchBehaviour = (url) => String(url).indexOf('api.groq.com') !== -1 ? openAiOk() : geminiOk();
seenUrls.length = 0;
r = await runSolver({ env: { GROQ_API_KEY: 'groq-key-1' }, body: { provider: 'groq', input: { question: 'Q?' } } });
check('Groq path runs via the OpenAI-compatible endpoint', r.status === 200 && r.json.decision === 'ok' && r.json.provider === 'groq', 'status=' + r.status + ' ' + JSON.stringify(r.json).slice(0, 200));
check('Groq run reports openai/gpt-oss-120b as the model used', r.json.model === 'openai/gpt-oss-120b', String(r.json.model));
check('Groq usage maps prompt/completion/total tokens', r.json.usage && r.json.usage.prompt === 120 && r.json.usage.completion === 60 && r.json.usage.total === 180, JSON.stringify(r.json.usage));
check('forced Groq run makes no Gemini call', seenUrls.every((u) => u.indexOf('generativelanguage.googleapis.com') === -1), seenUrls.join(' | '));
fetchBehaviour = null;

// OpenRouter, forced: the free model list is read from the API (the
// paid model in the list is ignored), preferred free model chosen.
fetchBehaviour = (url) => {
  if (String(url).indexOf('openrouter.ai/api/v1/models') !== -1) return openRouterModels();
  if (String(url).indexOf('openrouter.ai') !== -1) return openAiOk();
  return geminiOk();
};
seenUrls.length = 0;
r = await runSolver({ env: { OPENROUTER_API_KEY: 'or-key-1' }, body: { provider: 'openrouter', input: { question: 'Q?' } } });
check('OpenRouter path runs via the OpenAI-compatible endpoint', r.status === 200 && r.json.decision === 'ok' && r.json.provider === 'openrouter', 'status=' + r.status);
check('OpenRouter model is read from the API free list, not hard-coded', r.json.model === 'google/gemma-4-31b-it:free', String(r.json.model));
check('OpenRouter run actually fetched the models list', seenUrls.some((u) => u.indexOf('openrouter.ai/api/v1/models') !== -1), seenUrls.join(' | '));
fetchBehaviour = null;

// OpenRouter model override: body.openrouterModel wins, no list fetch.
fetchBehaviour = (url) => String(url).indexOf('openrouter.ai') !== -1 ? openAiOk() : geminiOk();
seenUrls.length = 0;
r = await runSolver({ env: { OPENROUTER_API_KEY: 'or-key-1' }, body: { provider: 'openrouter', openrouterModel: 'nvidia/nemotron-3.5-lightning:free', input: { question: 'Q?' } } });
check('body.openrouterModel overrides the discovered model', r.status === 200 && r.json.model === 'nvidia/nemotron-3.5-lightning:free', String(r.json.model));
check('model override skips the models list fetch', seenUrls.every((u) => u.indexOf('/api/v1/models') === -1), seenUrls.join(' | '));

// Gemini 429 falls back to lite, then to Groq: the daily quota is
// per-model, so a 429 on the primary does not mean the fallback (or
// the next provider) is exhausted.
fetchBehaviour = (url) => {
  if (String(url).indexOf('api.groq.com') !== -1) return openAiOk();
  if (String(url).indexOf('gemini-3.5-flash-lite') !== -1) return gemini429();
  return gemini429();
};
seenUrls.length = 0;
r = await runSolver({ env: { GEMINI_API_KEY: 'env-key-123', GROQ_API_KEY: 'groq-key-1' }, body: { input: { question: 'Q?' } } });
check('Gemini 429 on primary and lite fails over to Groq and succeeds', r.status === 200 && r.json.decision === 'ok' && r.json.provider === 'groq', 'status=' + r.status + ' ' + JSON.stringify(r.json).slice(0, 200));
check('lite was tried on the Gemini 429 before failing over', seenUrls.some((u) => u.indexOf('models/gemini-3.5-flash-lite:generateContent') !== -1), seenUrls.join(' | '));
check('failover response lists the failed Gemini attempts', Array.isArray(r.json.attempts) && r.json.attempts.some((a) => a.provider === 'gemini' && !a.ok), JSON.stringify(r.json.attempts));
fetchBehaviour = null;

// Gemini 429 with a working lite: lite answers, no provider switch.
fetchBehaviour = (url) => String(url).indexOf('gemini-3.5-flash-lite') !== -1 ? geminiOk() : gemini429();
seenUrls.length = 0;
r = await runSolver({ env: { GEMINI_API_KEY: 'env-key-123' }, body: { provider: 'gemini', input: { question: 'Q?' } } });
check('Gemini 429 on the primary retries with lite and succeeds', r.status === 200 && r.json.decision === 'ok' && r.json.provider === 'gemini' && r.json.model === 'gemini-3.5-flash-lite', 'status=' + r.status + ' model=' + r.json.model);
fetchBehaviour = null;

// All providers fail: 502 MODEL_ERROR listing every attempt.
fetchBehaviour = (url) => {
  if (String(url).indexOf('openrouter.ai/api/v1/models') !== -1) return openRouterModels();
  if (String(url).indexOf('openrouter.ai') !== -1) return openAi429();
  if (String(url).indexOf('api.groq.com') !== -1) return openAi429();
  return gemini429();
};
r = await runSolver({ env: { GEMINI_API_KEY: 'env-key-123', GROQ_API_KEY: 'groq-key-1', OPENROUTER_API_KEY: 'or-key-1' }, body: { input: { question: 'Q?' } } });
check('all providers failing returns 502 MODEL_ERROR', r.status === 502 && r.json.error === 'MODEL_ERROR', 'status=' + r.status);
check('MODEL_ERROR lists one failed attempt per provider', Array.isArray(r.json.attempts) && r.json.attempts.length === 3 && ['gemini', 'groq', 'openrouter'].every((p) => r.json.attempts.some((a) => a.provider === p && !a.ok)), JSON.stringify(r.json.attempts));
fetchBehaviour = null;

// Unknown provider name is rejected, not silently auto-routed.
r = await runSolver({ env: { GEMINI_API_KEY: 'env-key-123' }, body: { provider: 'nope', input: { question: 'Q?' } } });
check('unknown provider name still runs the default order', r.status === 200 && r.json.provider === 'gemini', 'status=' + r.status + ' provider=' + r.json.provider);

// 10. Cross-check (Phase 2): same agent on two providers, explicit
// agreement flag, agreement reported as agreement only.
fetchBehaviour = (url) => String(url).indexOf('api.groq.com') !== -1 ? openAiOk('A') : geminiOk();
r = await runSolver({ env: { GEMINI_API_KEY: 'env-key-123', GROQ_API_KEY: 'groq-key-1' }, body: { crosscheck: true, crosscheckProviders: ['gemini', 'groq'], input: { question: 'Q?' } } });
check('cross-check with both legs agreeing reports agree true', r.status === 200 && r.json.crosscheck && r.json.crosscheck.agree === true, 'status=' + r.status + ' ' + JSON.stringify(r.json.crosscheck).slice(0, 300));
check('cross-check returns both legs with provider and decision', r.json.crosscheck && r.json.crosscheck.runs.length === 2 && r.json.crosscheck.runs[0].provider === 'gemini' && r.json.crosscheck.runs[1].provider === 'groq' && r.json.crosscheck.runs.every((x) => x.ok), JSON.stringify(r.json.crosscheck && r.json.crosscheck.runs));
check('cross-check top level is the first leg decision, provider crosscheck', r.json.provider === 'crosscheck' && r.json.decision === 'ok', JSON.stringify({ provider: r.json.provider, decision: r.json.decision }));
check('cross-check carries the agreement-only note, never correctness', r.json.crosscheck && typeof r.json.crosscheck.agreementNote === 'string' && r.json.crosscheck.agreementNote.indexOf('agreement only') !== -1 && r.json.crosscheck.agreementNote.indexOf('NOT proof of correctness') !== -1, String(r.json.crosscheck && r.json.crosscheck.agreementNote));
fetchBehaviour = (url) => String(url).indexOf('api.groq.com') !== -1 ? openAiOk('B') : geminiOk();
r = await runSolver({ env: { GEMINI_API_KEY: 'env-key-123', GROQ_API_KEY: 'groq-key-1' }, body: { crosscheck: true, crosscheckProviders: ['gemini', 'groq'], input: { question: 'Q?' } } });
check('cross-check with legs disagreeing reports agree false', r.status === 200 && r.json.crosscheck && r.json.crosscheck.agree === false, JSON.stringify(r.json.crosscheck));
fetchBehaviour = (url) => String(url).indexOf('api.groq.com') !== -1 ? openAi429() : geminiOk();
r = await runSolver({ env: { GEMINI_API_KEY: 'env-key-123', GROQ_API_KEY: 'groq-key-1' }, body: { crosscheck: true, crosscheckProviders: ['gemini', 'groq'], input: { question: 'Q?' } } });
check('cross-check with a failed leg reports agree null', r.status === 200 && r.json.crosscheck && r.json.crosscheck.agree === null && r.json.crosscheck.runs[1].ok === false, JSON.stringify(r.json.crosscheck));
fetchBehaviour = null;

// 11. Cost guard (Phase 2): KV-backed, fail-closed, per-source stop
// and daily cap enforced in the Worker.
const today = new Date().toISOString().slice(0, 10);

// No KV binding at all: provider calls are refused, nothing is spent.
seenKeys.length = 0;
seenUrls.length = 0;
r = await runSolver({ env: { GEMINI_API_KEY: 'env-key-123' }, body: { input: { question: 'Q?' } }, noKv: true });
check('no KV binding fails closed with 503 GUARD_STORE_UNAVAILABLE', r.status === 503 && r.json.error === 'GUARD_STORE_UNAVAILABLE', 'status=' + r.status + ' ' + JSON.stringify(r.json).slice(0, 200));
check('guard failure calls no provider at all', seenUrls.length === 0, seenUrls.join(' | '));

// A stopped source is never called, even with a valid token.
let guardKv = mockKv();
await guardKv.put('guard:stopped:groq', '1');
seenUrls.length = 0;
r = await runSolver({ env: { GROQ_API_KEY: 'groq-key-1', MSK_GUARD_KV: guardKv }, body: { provider: 'groq', input: { question: 'Q?' } } });
check('stopped provider returns 423 PROVIDER_STOPPED', r.status === 423 && r.json.error === 'PROVIDER_STOPPED', 'status=' + r.status);
check('stopped provider is never fetched', seenUrls.every((u) => u.indexOf('api.groq.com') === -1), seenUrls.join(' | '));

// A provider over its daily cap is not called (OpenRouter cap is 50).
guardKv = mockKv();
await guardKv.put('guard:count:openrouter:' + today, '50');
seenUrls.length = 0;
r = await runSolver({ env: { OPENROUTER_API_KEY: 'or-key-1', MSK_GUARD_KV: guardKv }, body: { provider: 'openrouter', input: { question: 'Q?' } } });
check('provider over its daily cap returns 429 DAILY_CAP_REACHED', r.status === 429 && r.json.error === 'DAILY_CAP_REACHED', 'status=' + r.status);
check('capped provider is never fetched, not even the models list', seenUrls.every((u) => u.indexOf('openrouter.ai') === -1), seenUrls.join(' | '));

// A run under the cap counts it, and the count grows per run.
guardKv = mockKv();
fetchBehaviour = (url) => String(url).indexOf('api.groq.com') !== -1 ? openAiOk() : geminiOk();
r = await runSolver({ env: { GROQ_API_KEY: 'groq-key-1', MSK_GUARD_KV: guardKv }, body: { provider: 'groq', input: { question: 'Q?' } } });
check('successful run counts against the daily cap (120b bucket — solver without an excerpt stays on 120b)', r.status === 200 && (await guardKv.get('guard:count:groq:120b:' + today)) === '1', 'status=' + r.status + ' count=' + await guardKv.get('guard:count:groq:120b:' + today));
r = await runSolver({ env: { GROQ_API_KEY: 'groq-key-1', MSK_GUARD_KV: guardKv }, body: { provider: 'groq', input: { question: 'Q?' } } });
check('second run raises the same-day 120b count to 2', r.status === 200 && (await guardKv.get('guard:count:groq:120b:' + today)) === '2', 'count=' + await guardKv.get('guard:count:groq:120b:' + today));
fetchBehaviour = null;

// Guard endpoints: stop / status / start, all behind the run token.
guardKv = mockKv();
let g = await callWorker({ method: 'POST', path: '/guard/stop', body: { provider: 'groq' }, env: { MSK_GUARD_KV: guardKv } });
check('POST /guard/stop marks the provider stopped', g.status === 200 && g.json.ok === true && g.json.stopped === true, 'status=' + g.status + ' ' + JSON.stringify(g.json));
g = await callWorker({ method: 'GET', path: '/guard/status', env: { MSK_GUARD_KV: guardKv } });
check('GET /guard/status reports the stopped provider and its total cap (3000 = 3 models x 1000) + per-model caps', g.status === 200 && g.json.providers.groq.stopped === true && g.json.providers.groq.cap === 3000 && g.json.providers.groq.models && g.json.providers.groq.models['120b'].cap === 1000 && g.json.providers.groq.models['20b'].cap === 1000 && g.json.providers.groq.models.qwen.cap === 1000 && g.json.providers.groq.tokenCap === 600000 && g.json.providers.gemini.cap === 20 && g.json.providers.openrouter.cap === 50, JSON.stringify(g.json).slice(0, 500));
g = await callWorker({ method: 'POST', path: '/guard/start', body: { provider: 'groq' }, env: { MSK_GUARD_KV: guardKv } });
check('POST /guard/start clears the stop', g.status === 200 && g.json.ok === true && g.json.stopped === false, 'status=' + g.status);
g = await callWorker({ method: 'GET', path: '/guard/status', env: { MSK_GUARD_KV: guardKv } });
check('status after start shows the provider running again', g.status === 200 && g.json.providers.groq.stopped === false, JSON.stringify(g.json.providers.groq));
g = await callWorker({ method: 'POST', path: '/guard/cap', body: { provider: 'groq', cap: 5 }, env: { MSK_GUARD_KV: guardKv } });
check('POST /guard/cap sets a per-provider daily cap override', g.status === 200 && g.json.ok === true && g.json.cap === 5 && g.json.override === true, 'status=' + g.status + ' ' + JSON.stringify(g.json));
await guardKv.put('guard:count:groq:120b:' + today, '5');
fetchBehaviour = (url) => String(url).indexOf('api.groq.com') !== -1 ? openAiOk() : geminiOk();
r = await runSolver({ env: { GROQ_API_KEY: 'groq-key-1', MSK_GUARD_KV: guardKv }, body: { provider: 'groq', input: { question: 'Q?' } } });
check('cap override is enforced: 5 of 5 used blocks the next run', r.status === 429 && r.json.error === 'DAILY_CAP_REACHED', 'status=' + r.status);
g = await callWorker({ method: 'POST', path: '/guard/cap', body: { provider: 'groq', cap: null }, env: { MSK_GUARD_KV: guardKv } });
check('POST /guard/cap with null clears the override back to default', g.status === 200 && g.json.cap === 1000 && g.json.override === false, 'status=' + g.status + ' ' + JSON.stringify(g.json));
fetchBehaviour = null;

// Guard endpoints need the run token, and fail closed without KV.
g = await callWorker({ method: 'POST', path: '/guard/stop', body: { provider: 'groq' }, env: { MSK_GUARD_KV: guardKv }, noToken: true });
check('POST /guard/stop without the run token returns 401', g.status === 401 && g.json.error === 'UNAUTHORIZED', 'status=' + g.status);
g = await callWorker({ method: 'POST', path: '/guard/stop', body: { provider: 'nope' }, env: { MSK_GUARD_KV: guardKv } });
check('POST /guard/stop with an unknown provider returns 400', g.status === 400 && g.json.error === 'INVALID_PROVIDER', 'status=' + g.status);
g = await callWorker({ method: 'GET', path: '/guard/status', env: {}, noKv: true });
check('GET /guard/status without a KV binding fails closed', g.status === 503 && g.json.error === 'GUARD_STORE_UNAVAILABLE', 'status=' + g.status);

// OpenRouter default model: when the models list cannot be read, the
// documented default is used. A fresh worker copy is needed because
// the model cache lives per module instance.
async function freshWorker() {
  const p = path.join(os.tmpdir(), 'msk-worker-fresh-' + process.pid + '-' + Date.now() + '-' + Math.floor(Math.random() * 100000) + '.mjs');
  fs.copyFileSync(path.join(root, 'worker', 'src', 'index.js'), p);
  const w = (await import(pathToFileURL(p).href)).default;
  fs.unlinkSync(p);
  return w;
}
fetchBehaviour = (url) => {
  if (String(url).indexOf('openrouter.ai/api/v1/models') !== -1) return new Response('upstream down', { status: 500 });
  if (String(url).indexOf('openrouter.ai') !== -1) return openAiOk();
  return geminiOk();
};
{
  const w2 = await freshWorker();
  const kv2 = mockKv();
  const req2 = new Request('http://localhost/run/solver', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-worker-token': 'test-worker-token', 'cf-connecting-ip': '127.0.0.9' },
    body: JSON.stringify({ provider: 'openrouter', input: { question: 'Q?' } })
  });
  const res2 = await w2.fetch(req2, { WORKER_TOKEN: 'test-worker-token', OPENROUTER_API_KEY: 'or-key-1', MSK_GUARD_KV: kv2 });
  const j2 = await res2.json();
  check('OpenRouter list failure falls back to the documented default model', res2.status === 200 && j2.model === 'google/gemma-4-31b-it:free', 'status=' + res2.status + ' model=' + j2.model);
}
fetchBehaviour = null;

// 11. Approved agent prompts (section 39): the draft prompts are sent
// to the model verbatim with the shared block + decision memory, and
// unverified / broken questions route to a human (decision 12).
// Prompt capture: the model request body carries the full prompt.
seenBodies.length = 0;
r = await runAgent('classifier', { ip: '127.0.0.39', env: { GEMINI_API_KEY: 'env-key-123' }, body: { input: { question: 'Q?' } } });
var classifierPrompt = seenBodies.join('\n');
check('classifier prompt opens with the shared block', classifierPrompt.indexOf('You ADVISE ONLY') !== -1 && classifierPrompt.indexOf('never invent a reference') !== -1, classifierPrompt.slice(0, 120));
check('classifier prompt injects its decision-memory rules (DM-003 — not DM-001; DM-007 via the shared block, S4)', classifierPrompt.indexOf('DM-003') !== -1 && classifierPrompt.indexOf('DM-007') === -1 && classifierPrompt.indexOf('Final approval is always') !== -1 && classifierPrompt.indexOf('human (the team + Dr Omar)') !== -1 && classifierPrompt.indexOf('DM-001') === -1, '');
check('classifier prompt carries the approved output shape', classifierPrompt.indexOf('candidateChapters') !== -1 && classifierPrompt.indexOf('verified or unverified or needs-human') !== -1 && classifierPrompt.indexOf('Nerve injuries go in the last chapter') !== -1, '');
seenBodies.length = 0;
r = await runAgent('solver', { ip: '127.0.0.39', env: { GEMINI_API_KEY: 'env-key-123' }, body: { input: { question: 'Q?' } } });
var solverPrompt = seenBodies.join('\n');
check('solver prompt injects its decision-memory rules (DM-001, DM-002, DM-006; DM-007 via the shared block, S4)', solverPrompt.indexOf('DM-001') !== -1 && solverPrompt.indexOf('DM-002') !== -1 && solverPrompt.indexOf('DM-006') !== -1 && solverPrompt.indexOf('DM-007') === -1 && solverPrompt.indexOf('Final approval is always') !== -1 && solverPrompt.indexOf('human (the team + Dr Omar)') !== -1, '');
check('solver prompt carries the approved output shape (verification, untrusted key)', solverPrompt.indexOf('verification') !== -1 && solverPrompt.indexOf('source-key') !== -1 && solverPrompt.indexOf('UNTRUSTED') !== -1 && solverPrompt.indexOf('Never guess') !== -1, '');
seenBodies.length = 0;
r = await runAgent('extractor', { ip: '127.0.0.39', env: { GEMINI_API_KEY: 'env-key-123' }, body: { input: { text: 'Q1 ...', originalFile: 'UPPER LIMB MCQS.pdf' } } });
var extractorPrompt = seenBodies.join('\n');
check('extractor prompt is text + original filename (decision 9)', extractorPrompt.indexOf('DM-004') !== -1 && extractorPrompt.indexOf('extracted-raw') !== -1 && extractorPrompt.indexOf('Original file: UPPER LIMB MCQS.pdf') !== -1, '');
seenBodies.length = 0;
r = await runAgent('reporter', { ip: '127.0.0.39', env: { GEMINI_API_KEY: 'env-key-123' }, body: { input: { questions: [] } } });
var reporterPrompt = seenBodies.join('\n');
check('reporter prompt carries the per-question summary shape (decision 8)', reporterPrompt.indexOf('perQuestion') !== -1 && reporterPrompt.indexOf('finalStatus') !== -1 && reporterPrompt.indexOf('solutionConfirmed') !== -1, '');
seenBodies.length = 0;
r = await runAgent('source-reviewer', { ip: '127.0.0.39', env: { GEMINI_API_KEY: 'env-key-123' }, body: { input: { question: 'Q?', originalFile: 'f.pdf', sourceType: 'mock' } } });
var sourcePrompt = seenBodies.join('\n');
check('source-reviewer prompt receives the original file + source type', sourcePrompt.indexOf('unverifiedNotes') !== -1 && sourcePrompt.indexOf('DM-005') !== -1 && sourcePrompt.indexOf('f.pdf') !== -1 && sourcePrompt.indexOf('mock') !== -1, '');

// General-reviewer brief: the decision-memory rules travel with it.
r = await runAgent('general-reviewer', { ip: '127.0.0.39', env: { GEMINI_API_KEY: 'env-key-123' }, body: { input: { question: 'Q?', decisions: [] } } });
var dmRules = r.json.result && r.json.result.brief && r.json.result.brief.decisionMemoryRules;
check('general-reviewer brief carries all 7 decision-memory rules', Array.isArray(dmRules) && dmRules.length === 7 && dmRules.some((x) => x.id === 'DM-001') && dmRules.some((x) => x.id === 'DM-007') && dmRules.every((x) => typeof x.rule === 'string' && x.rule.length > 0), JSON.stringify(dmRules || []).slice(0, 200));

// Decision 12: verified:false / solutionVerified:false / break route
// to a human immediately, whatever the confidence.
fetchBehaviour = () => geminiText('{"answer":"A","reason":"not verified","verified":false,"verification":"none","confidence":90}');
r = await runSolver({ ip: '127.0.0.39', env: { GEMINI_API_KEY: 'env-key-123' }, body: { input: { question: 'Q?' } } });
check('solver verified:false routes to a human despite 90% confidence (decision 12)', r.status === 200 && r.json.decision === 'human', 'status=' + r.status + ' decision=' + r.json.decision);
fetchBehaviour = () => geminiText('{"answer":"A","reason":"from the book","verified":true,"verification":"curriculum","curriculumRef":"book ch 2","confidence":90}');
r = await runSolver({ ip: '127.0.0.39', env: { GEMINI_API_KEY: 'env-key-123' }, body: { input: { question: 'Q?' } } });
check('solver verified:true with high confidence stays ok', r.status === 200 && r.json.decision === 'ok', 'status=' + r.status + ' decision=' + r.json.decision);
fetchBehaviour = () => geminiText('{"verdict":"no-break","solutionVerified":false,"confidence":90,"reason":"cannot confirm"}');
r = await runAgent('skeptic', { ip: '127.0.0.39', env: { GEMINI_API_KEY: 'env-key-123' }, body: { input: { question: 'Q?' } } });
check('skeptic solutionVerified:false routes to a human', r.status === 200 && r.json.decision === 'human', 'status=' + r.status + ' decision=' + r.json.decision);
fetchBehaviour = () => geminiText('{"verdict":"break","breaks":[{"type":"two-correct-answers","proof":"both B and C follow from the book"}],"solutionVerified":false,"confidence":90,"reason":"broken"}');
r = await runAgent('skeptic', { ip: '127.0.0.39', env: { GEMINI_API_KEY: 'env-key-123' }, body: { input: { question: 'Q?' } } });
check('skeptic break routes to a human', r.status === 200 && r.json.decision === 'human', 'status=' + r.status + ' decision=' + r.json.decision);
fetchBehaviour = () => geminiText('{"verdict":"no-break","solutionVerified":true,"confidence":90,"reason":"confirmed"}');
r = await runAgent('skeptic', { ip: '127.0.0.39', env: { GEMINI_API_KEY: 'env-key-123' }, body: { input: { question: 'Q?' } } });
check('skeptic no-break with a confirmed solution stays ok', r.status === 200 && r.json.decision === 'ok', 'status=' + r.status + ' decision=' + r.json.decision);
fetchBehaviour = () => geminiText('{"limb":"UL","chapter":"Bones","needsHuman":true,"confidence":90,"reason":"ambiguous"}');
r = await runAgent('classifier', { ip: '127.0.0.39', env: { GEMINI_API_KEY: 'env-key-123' }, body: { input: { question: 'Q?' } } });
check('classifier needsHuman still routes to a human', r.status === 200 && r.json.decision === 'human', 'status=' + r.status + ' decision=' + r.json.decision);
fetchBehaviour = null;

// Cross-check: a leg whose answer is unverified routes to a human
// even when the other leg is fine.
fetchBehaviour = (url) => String(url).indexOf('api.groq.com') !== -1
  ? openAiText('{"answer":"A","reason":"ok","verified":true,"confidence":90}')
  : geminiText('{"answer":"A","reason":"unverified","verified":false,"confidence":90}');
r = await runSolver({ ip: '127.0.0.39', env: { GEMINI_API_KEY: 'env-key-123', GROQ_API_KEY: 'groq-key-1' }, body: { crosscheck: true, input: { question: 'Q?' } } });
check('cross-check leg with verified:false routes to a human', r.status === 200 && r.json.crosscheck && r.json.crosscheck.runs[0].decision === 'human' && r.json.crosscheck.runs[1].decision === 'ok' && r.json.decision === 'human', 'status=' + r.status + ' ' + JSON.stringify(r.json.crosscheck && r.json.crosscheck.runs.map((x) => x.decision)));
fetchBehaviour = null;

// 12. Retrieval wiring: the curriculum excerpt travels to the
// solver, skeptic and source-reviewer prompts only, with its citation
// and version; a missing excerpt is recorded as missing; the response
// echoes the curriculum version.
fetchBehaviour = null;
seenBodies.length = 0;
r = await runAgent('solver', { ip: '127.0.0.39', env: { GEMINI_API_KEY: 'env-key-123' }, body: { input: { question: 'Q?', curriculumExcerpt: 'Supraspinatus initiates abduction from 0 to 18 degrees.', curriculumCitation: 'Upper limb تجميعات.pdf p.3', curriculumVersion: '2026-12-03' } } });
var solverExcerptPrompt = seenBodies.join('\n');
check('solver prompt carries the curriculum excerpt + citation + version', solverExcerptPrompt.indexOf('Curriculum reference') !== -1 && solverExcerptPrompt.indexOf('Supraspinatus initiates abduction') !== -1 && solverExcerptPrompt.indexOf('Upper limb تجميعات.pdf p.3') !== -1 && solverExcerptPrompt.indexOf('2026-12-03') !== -1, solverExcerptPrompt.slice(0, 200));
check('solver response echoes the curriculum version', r.status === 200 && r.json.curriculumVersion === '2026-12-03', 'status=' + r.status + ' version=' + r.json.curriculumVersion);
seenBodies.length = 0;
r = await runAgent('skeptic', { ip: '127.0.0.39', env: { GEMINI_API_KEY: 'env-key-123' }, body: { input: { question: 'Q?', curriculumExcerpt: 'Supraspinatus initiates abduction from 0 to 18 degrees.', curriculumCitation: 'Upper limb تجميعات.pdf p.3', curriculumVersion: '2026-12-03' } } });
var skepticExcerptPrompt = seenBodies.join('\n');
check('skeptic prompt carries the curriculum excerpt + citation', skepticExcerptPrompt.indexOf('Curriculum reference') !== -1 && skepticExcerptPrompt.indexOf('Supraspinatus initiates abduction') !== -1 && skepticExcerptPrompt.indexOf('Upper limb تجميعات.pdf p.3') !== -1, '');
seenBodies.length = 0;
r = await runAgent('source-reviewer', { ip: '127.0.0.39', env: { GEMINI_API_KEY: 'env-key-123' }, body: { input: { question: 'Q?', originalFile: 'f.pdf', sourceType: 'mock', curriculumExcerpt: 'Supraspinatus initiates abduction from 0 to 18 degrees.', curriculumCitation: 'Upper limb تجميعات.pdf p.3', curriculumVersion: '2026-12-03' } } });
var srcExcerptPrompt = seenBodies.join('\n');
check('source-reviewer prompt carries the curriculum excerpt + citation', srcExcerptPrompt.indexOf('Curriculum reference') !== -1 && srcExcerptPrompt.indexOf('Supraspinatus initiates abduction') !== -1 && srcExcerptPrompt.indexOf('Upper limb تجميعات.pdf p.3') !== -1, '');
seenBodies.length = 0;
r = await runAgent('classifier', { ip: '127.0.0.39', env: { GEMINI_API_KEY: 'env-key-123' }, body: { input: { question: 'Q?', curriculumExcerpt: 'Supraspinatus initiates abduction from 0 to 18 degrees.', curriculumCitation: 'Upper limb تجميعات.pdf p.3', curriculumVersion: '2026-12-03' } } });
var classifierExcerptPrompt = seenBodies.join('\n');
check('classifier prompt does NOT carry a curriculum reference', classifierExcerptPrompt.indexOf('Curriculum reference') === -1, classifierExcerptPrompt.slice(0, 200));
seenBodies.length = 0;
r = await runAgent('solver', { ip: '127.0.0.39', env: { GEMINI_API_KEY: 'env-key-123' }, body: { input: { question: 'Q?', curriculumExcerptMissing: true, curriculumVersion: '2026-12-03' } } });
var missingPrompt = seenBodies.join('\n');
check('solver prompt with no excerpt carries the "none attached" note', missingPrompt.indexOf('Curriculum reference: none attached') !== -1 && missingPrompt.indexOf('Do not invent one') !== -1, '');
check('solver response without an excerpt still echoes the version', r.status === 200 && r.json.curriculumVersion === '2026-12-03', 'status=' + r.status);
seenBodies.length = 0;
r = await runAgent('solver', { ip: '127.0.0.39', env: { GEMINI_API_KEY: 'env-key-123' }, body: { input: { question: 'Q?' } } });
var plainPrompt = seenBodies.join('\n');
check('solver prompt without any excerpt field has no reference block (back-compat)', plainPrompt.indexOf('Curriculum reference') === -1, '');
fetchBehaviour = null;

// 13. Batch runner: one agent step per cron tick, server-side.
//     The Worker runs the pipeline over many questions from KV state;
//     the site only creates, monitors and applies. No real model calls
//     leave the process: fetch is stubbed (geminiOk / geminiText).
const batchKv = mockKv();
const batchEnv = { MSK_GUARD_KV: batchKv, GEMINI_API_KEY: 'env-key-123' };
const batchToday = new Date().toISOString().slice(0, 10);
const tickBatch = () => worker.scheduled({ cron: '* * * * *' }, batchEnv, {});
const batchQs = [
  { qid: 'BATCH-001', question: 'BATCH-001\nWhich muscle initiates shoulder abduction?\nA) Supraspinatus\nB) Deltoid', text: 'Which muscle initiates shoulder abduction?\nA) Supraspinatus\nB) Deltoid', originalFile: 'Upper limb test.pdf', sourceType: 'mock', curriculumExcerpt: 'Supraspinatus initiates abduction from 0 to 18 degrees.', curriculumCitation: 'Upper limb تجميعات.pdf p3', curriculumVersion: '2026-12-03' },
  { qid: 'BATCH-002', question: 'BATCH-002\nWhich nerve supplies the deltoid?\nA) Axillary\nB) Radial', text: 'Which nerve supplies the deltoid?\nA) Axillary\nB) Radial', originalFile: 'Upper limb test.pdf', sourceType: 'mock', curriculumExcerptMissing: true, curriculumVersion: '2026-12-03' },
];
async function batchStatus() {
  const r = await callWorker({ method: 'GET', path: '/batch/status', env: batchEnv });
  return r;
}
async function batchRecord() {
  const raw = await batchKv.get('batch:active');
  if (!raw) return null;
  return JSON.parse(await batchKv.get('batch:' + raw));
}

c = await callWorker({ method: 'POST', path: '/batch/create', body: { questions: [], selection: { rule: 'all-eligible' } }, env: batchEnv });
check('batch create with no questions returns 400 INVALID_BATCH', c.status === 400 && c.json && c.json.error === 'INVALID_BATCH', 'status=' + c.status);
c = await callWorker({ method: 'POST', path: '/batch/create', body: { questions: [batchQs[0], batchQs[0]], selection: { rule: 'all-eligible' } }, env: batchEnv });
check('batch create with duplicate qids returns 400 INVALID_BATCH', c.status === 400 && c.json && c.json.error === 'INVALID_BATCH', 'status=' + c.status);
c = await callWorker({ method: 'POST', path: '/batch/create', body: { questions: batchQs, selection: { rule: 'all-eligible' } }, env: batchEnv, noToken: true });
check('batch create without the worker token returns 401', c.status === 401, 'status=' + c.status);
c = await callWorker({ method: 'POST', path: '/batch/create', body: { questions: batchQs, selection: { rule: 'all-eligible' } }, env: batchEnv });
check('batch create succeeds: 2 questions, status active', c.status === 200 && c.json && c.json.ok === true && c.json.questions === 2 && c.json.status === 'active', 'status=' + c.status + ' ' + JSON.stringify(c.json));
const batchId = c.json && c.json.batchId;
c = await callWorker({ method: 'POST', path: '/batch/create', body: { questions: batchQs, selection: { rule: 'all-eligible' } }, env: batchEnv });
check('second create while a batch is active returns 409 BATCH_ACTIVE', c.status === 409 && c.json && c.json.error === 'BATCH_ACTIVE', 'status=' + c.status);
c = await batchStatus();
check('batch status shows the active batch with 2 question summaries', c.status === 200 && c.json && c.json.batch && c.json.batch.id === batchId && c.json.questions.length === 2 && c.json.batch.status === 'active', 'status=' + c.status);

// Tick 1: classifier on BATCH-001 — one model call, one step recorded.
// (Speedup S1: the extractor runs at PDF import, never per question,
// so the batch starts at the classifier.)
seenUrls.length = 0;
let t = await tickBatch();
check('tick 1 runs the classifier on BATCH-001 (one model call)', t && t.ok === true && t.qid === 'BATCH-001' && t.agent === 'classifier' && seenUrls.filter((u) => u.indexOf('generateContent') !== -1).length === 1, JSON.stringify(t));
let rec = await batchRecord();
check('position advanced to the source-reviewer after tick 1', !!rec && rec.pos.qi === 0 && rec.pos.ai === 1 && rec.stats.stepsDone === 1, JSON.stringify(rec && rec.pos));

// Idempotent resume: rewind the position to the recorded step — the
// tick must skip it WITHOUT a second model call.
seenUrls.length = 0;
rec.pos = { qi: 0, ai: 0 };
await batchKv.put('batch:' + batchId, JSON.stringify(rec));
t = await tickBatch();
check('rewound tick skips the recorded step (no second model call)', t && t.ok === true && t.skipped === true && seenUrls.filter((u) => u.indexOf('generateContent') !== -1).length === 0, JSON.stringify(t));
rec = await batchRecord();
check('position re-advanced after the skip', !!rec && rec.pos.qi === 0 && rec.pos.ai === 1, JSON.stringify(rec && rec.pos));

// Cap: fill the Gemini daily count — the next tick pauses the batch
// at that exact step instead of burning the budget or dropping the
// question.
seenUrls.length = 0;
await batchKv.put('guard:count:gemini:' + batchToday, '20');
t = await tickBatch();
check('tick at the daily cap pauses the batch (paused-cap) with no model call', t && t.ok === true && t.paused === true && t.reason === 'DAILY_CAP_REACHED' && seenUrls.filter((u) => u.indexOf('generateContent') !== -1).length === 0, JSON.stringify(t));
rec = await batchRecord();
check('cap pause keeps the exact resume position', !!rec && rec.status === 'paused-cap' && rec.pos.qi === 0 && rec.pos.ai === 1 && !!rec.stoppedReason, JSON.stringify(rec && { status: rec.status, pos: rec.pos }));
c = await batchStatus();
check('batch status reports paused-cap with the reason', c.status === 200 && c.json && c.json.batch.status === 'paused-cap' && (c.json.batch.stoppedReason || '').indexOf('20') !== -1, JSON.stringify(c.json && c.json.batch && { status: c.json.batch.status, reason: c.json.batch.stoppedReason }));

// Simulate tomorrow: yesterday's stop day + a fresh count — the tick
// resumes from the recorded position and runs the pending step once.
await batchKv.delete('guard:count:gemini:' + batchToday);
rec.stoppedDay = '2000-01-01';
await batchKv.put('batch:' + batchId, JSON.stringify(rec));
seenUrls.length = 0;
t = await tickBatch();
check('next-day tick auto-resumes and runs the pending source-reviewer once', t && t.ok === true && t.qid === 'BATCH-001' && t.agent === 'source-reviewer' && seenUrls.filter((u) => u.indexOf('generateContent') !== -1).length === 1, JSON.stringify(t));

// Finish BATCH-001: the solver (3rd model call) returns verified:false,
// so the question must route to a human — while the general-reviewer
// brief (decision 'human' by design) must NOT count toward that.
// (Speedup S2: 5 agents per question — the reporter runs once per
// batch, at batch end, so the 5 ticks here run solver, skeptic,
// general-reviewer, then BATCH-002's classifier + source-reviewer.)
let modelCalls = 0;
fetchBehaviour = (url) => {
  modelCalls++;
  // 1st model call after this point is the solver (skeptic 2nd;
  // the general-reviewer calls no model).
  if (modelCalls === 1) return geminiText('{"answer":"B","reason":"excerpt does not support it","verified":false,"confidence":90}');
  return geminiOk();
};
seenBodies.length = 0;
for (let i = 0; i < 5; i++) { t = await tickBatch(); }
fetchBehaviour = null;
c = await callWorker({ method: 'GET', path: '/batch/sync', env: batchEnv });
const q1 = c.json && c.json.questions && c.json.questions.find((q) => q.qid === 'BATCH-001');
check('BATCH-001 finished with needsHuman (solver verified:false)', !!q1 && !!q1.outcome && q1.outcome.needsHuman === true && q1.decisions.length === 5, JSON.stringify(q1 && { outcome: q1.outcome, steps: q1.decisions.length }));
check('solver decision carries verified:false in its result', !!q1 && (q1.decisions || []).some((d) => d.agent === 'solver' && d.result && d.result.verified === false), '');
check('solver call carried the stored excerpt + citation', seenBodies.join('\n').indexOf('Supraspinatus initiates abduction from 0 to 18 degrees.') !== -1 && seenBodies.join('\n').indexOf('Upper limb تجميعات.pdf p3') !== -1, '');
check('no reporter decision per question (Speedup S2: reporter runs once per batch)', !!q1 && !(q1.decisions || []).some((d) => d.agent === 'reporter'), '');
check('per-question summary is stored on the question (Speedup S2)', !!q1 && !!q1.perQuestion && q1.perQuestion.qid === 'BATCH-001' && q1.perQuestion.solutionConfirmed === false && q1.perQuestion.finalStatus === 'needs-human', JSON.stringify(q1 && q1.perQuestion));

// Finish BATCH-002 (no excerpt): all-ok decisions — the only 'human'
// is the general-reviewer brief, which must NOT route it to a human.
// (Speedup S2: the 6 ticks run solver, skeptic, general-reviewer,
// then the batch-end reporter once, then two finished no-ops. The
// reporter gets a proper report JSON — a missing report string is
// treated as a failed attempt.)
seenBodies.length = 0;
fetchBehaviour = (url, init) => {
  const body = (init && init.body) ? String(init.body) : '';
  if (body.indexOf('You are the Reporter') !== -1) return geminiText('{"perQuestion":[],"report":"# تقرير الدفعة\\n\\nخلصت.","confidence":100}');
  if (body.indexOf('You are the Solver') !== -1) return geminiText('{"answer":"A","reason":"curriculum supports it","verified":true,"confidence":90}');
  return geminiOk();
};
for (let i = 0; i < 6; i++) { t = await tickBatch(); }
fetchBehaviour = null;
c = await callWorker({ method: 'GET', path: '/batch/sync', env: batchEnv });
const q2 = c.json && c.json.questions && c.json.questions.find((q) => q.qid === 'BATCH-002');
check('BATCH-002 finished clean (general-reviewer brief does not route to a human)', !!q2 && !!q2.outcome && q2.outcome.needsHuman === false && q2.decisions.length === 5, JSON.stringify(q2 && { outcome: q2.outcome, steps: q2.decisions.length }));
check('solver call for the excerpt-less question carries the none-attached note', seenBodies.join('\n').indexOf('Curriculum reference: none attached') !== -1, '');
check('per-question summary is stored for BATCH-002 too', !!q2 && !!q2.perQuestion && q2.perQuestion.qid === 'BATCH-002' && q2.perQuestion.solutionConfirmed === true && q2.perQuestion.finalStatus === 'in-review', JSON.stringify(q2 && q2.perQuestion));
c = await batchStatus();
check('batch finished: 2 questions done, 1 needs-human, report done', c.status === 200 && c.json && c.json.batch.status === 'finished' && c.json.batch.stats.questionsDone === 2 && c.json.batch.stats.questionsNeedsHuman === 1 && c.json.batch.reportStatus === 'done' && c.json.batch.report && typeof c.json.batch.report.report === 'string' && c.json.batch.report.report.indexOf('تقرير الدفعة') !== -1, JSON.stringify(c.json && c.json.batch && { status: c.json.batch.status, stats: c.json.batch.stats, reportStatus: c.json.batch.reportStatus }));

// Pause / resume / stop on a fresh batch, then create again.
c = await callWorker({ method: 'POST', path: '/batch/create', body: { questions: [batchQs[0]], selection: { rule: 'all-eligible' } }, env: batchEnv });
check('create after a finished batch succeeds', c.status === 200 && c.json && c.json.ok === true, 'status=' + c.status);
c = await callWorker({ method: 'POST', path: '/batch/pause', body: {}, env: batchEnv });
check('pause stops the batch', c.status === 200 && c.json && c.json.status === 'paused', JSON.stringify(c.json));
seenUrls.length = 0;
t = await tickBatch();
check('tick while paused is a no-op (no model call)', t && t.ok === true && t.noop === true && seenUrls.filter((u) => u.indexOf('generateContent') !== -1).length === 0, JSON.stringify(t));
c = await callWorker({ method: 'POST', path: '/batch/resume', body: {}, env: batchEnv });
check('resume re-activates the batch', c.status === 200 && c.json && c.json.status === 'active', JSON.stringify(c.json));
c = await callWorker({ method: 'POST', path: '/batch/stop', body: {}, env: batchEnv });
check('stop ends the batch terminally', c.status === 200 && c.json && c.json.status === 'stopped', JSON.stringify(c.json));
t = await tickBatch();
check('tick after stop is a no-op', t && t.ok === true && t.noop === true, JSON.stringify(t));

// Model errors: 3 failed attempts on one step record an 'error'
// decision (routed to a human) instead of retrying forever.
c = await callWorker({ method: 'POST', path: '/batch/create', body: { questions: [batchQs[0]], selection: { rule: 'all-eligible' } }, env: batchEnv });
check('create for the error-retry batch succeeds', c.status === 200 && c.json && c.json.ok === true, 'status=' + c.status);
let failLeft = 3;
fetchBehaviour = () => {
  if (failLeft > 0) { failLeft--; throw new Error('network down'); }
  return geminiOk();
};
t = await tickBatch();
check('failing tick 1 records an attempt, does not advance', t && t.ok === true && t.retried === true && t.attempts === 1, JSON.stringify(t));
t = await tickBatch();
check('failing tick 2 records attempt 2', t && t.ok === true && t.retried === true && t.attempts === 2, JSON.stringify(t));
t = await tickBatch();
check('3rd failure records an error decision and advances', t && t.ok === true && t.decision === 'error' && t.attempts === 3, JSON.stringify(t));
fetchBehaviour = null;
c = await callWorker({ method: 'GET', path: '/batch/sync', env: batchEnv });
const qe = c.json && c.json.questions && c.json.questions[0];
check('error decision is stored with the 3-times reason', !!qe && (qe.decisions || []).some((d) => d.agent === 'classifier' && d.decision === 'error' && (d.reason || '').indexOf('3 times') !== -1), JSON.stringify(qe && qe.decisions && qe.decisions[0]));

c = await callWorker({ method: 'GET', path: '/', env: batchEnv });
check('GET / reports the batch tick (one agent step per cron tick)', c.status === 200 && c.json && c.json.batch && c.json.batch.tick === 'one agent step per cron tick' && c.json.batch.cron === '* * * * *', JSON.stringify(c.json && c.json.batch));
check('wrangler.toml declares the 1-minute cron trigger', fs.readFileSync(path.join(root, 'worker', 'wrangler.toml'), 'utf8').indexOf('crons = ["* * * * *"]') !== -1, '');

// 14. Speedup S1: cache instrumentation + extractor skip + text dedup.
//     Groq answers prompt_tokens_details.cached_tokens and
//     x-ratelimit-* headers; the run trace must surface both, and the
//     per-question pipeline must not run the extractor or send the
//     question text twice.
function openAiTextCached(text, cached) {
  return new Response(JSON.stringify({ choices: [{ message: { content: text } }], usage: { prompt_tokens: 1000, completion_tokens: 200, total_tokens: 1200, prompt_tokens_details: { cached_tokens: cached } } }), { status: 200, headers: { 'content-type': 'application/json', 'x-ratelimit-limit-requests': '30', 'x-ratelimit-remaining-requests': '27', 'x-ratelimit-limit-tokens': '8000', 'x-ratelimit-remaining-tokens': '6200' } });
}
fetchBehaviour = (url) => String(url).indexOf('api.groq.com') !== -1
  ? openAiTextCached('{"answer":"A","reason":"ok","verified":true,"confidence":90}', 780)
  : geminiOk();
r = await runSolver({ ip: '127.0.0.39', env: { GEMINI_API_KEY: 'env-key-123', GROQ_API_KEY: 'groq-key-1' }, body: { provider: 'groq', input: { question: 'Q?' } } });
check('groq run surfaces usage.cached from prompt_tokens_details', r.status === 200 && r.json.usage && r.json.usage.cached === 780 && r.json.usage.prompt === 1000 && r.json.usage.total === 1200, 'status=' + r.status + ' ' + JSON.stringify(r.json.usage));
check('groq run surfaces the rate-limit headers in rateLimit', r.status === 200 && r.json.rateLimit && r.json.rateLimit.limitRequests === 30 && r.json.rateLimit.remainingRequests === 27 && r.json.rateLimit.limitTokens === 8000 && r.json.rateLimit.remainingTokens === 6200, JSON.stringify(r.json.rateLimit));
fetchBehaviour = (url) => String(url).indexOf('api.groq.com') !== -1 ? openAiText('{"answer":"A","reason":"ok","verified":true,"confidence":90}') : geminiOk();
r = await runSolver({ ip: '127.0.0.39', env: { GEMINI_API_KEY: 'env-key-123', GROQ_API_KEY: 'groq-key-1' }, body: { provider: 'groq', input: { question: 'Q?' } } });
check('groq run without cache details or headers reads cached null + rateLimit nulls', r.status === 200 && r.json.usage && r.json.usage.cached === null && r.json.rateLimit && r.json.rateLimit.remainingRequests === null && r.json.rateLimit.remainingTokens === null, JSON.stringify({ usage: r.json.usage, rateLimit: r.json.rateLimit }));
fetchBehaviour = (url) => String(url).indexOf('api.groq.com') !== -1
  ? openAiTextCached('{"answer":"A","reason":"ok","verified":true,"confidence":90}', 780)
  : geminiText('{"answer":"A","reason":"ok","verified":true,"confidence":90}');
r = await runSolver({ ip: '127.0.0.39', env: { GEMINI_API_KEY: 'env-key-123', GROQ_API_KEY: 'groq-key-1' }, body: { crosscheck: true, input: { question: 'Q?' } } });
check('cross-check groq leg carries usage.cached + rateLimit', r.status === 200 && r.json.crosscheck && r.json.crosscheck.runs[1] && r.json.crosscheck.runs[1].usage && r.json.crosscheck.runs[1].usage.cached === 780 && r.json.crosscheck.runs[1].rateLimit && r.json.crosscheck.runs[1].rateLimit.remainingRequests === 27, JSON.stringify(r.json.crosscheck && r.json.crosscheck.runs[1]));
fetchBehaviour = null;

// Batch dedup + extractor skip, on a fresh KV so the finished
// section-13 batches do not interfere.
const s1Kv = mockKv();
const s1Env = { MSK_GUARD_KV: s1Kv, GEMINI_API_KEY: 'env-key-123' };
const s1Tick = () => worker.scheduled({ cron: '* * * * *' }, s1Env, {});
c = await callWorker({ method: 'POST', path: '/batch/create', body: { questions: [{ qid: 'BATCH-NOTEXT', question: 'BATCH-NOTEXT\nQ?' }], selection: { rule: 'all-eligible' } }, env: s1Env });
check('batch create accepts a question without text (extractor never runs in batches)', c.status === 200 && c.json && c.json.ok === true, 'status=' + c.status + ' ' + JSON.stringify(c.json));
c = await callWorker({ method: 'POST', path: '/batch/stop', body: {}, env: s1Env });
check('stop clears the no-text batch for the next create', c.status === 200 && c.json && c.json.status === 'stopped', JSON.stringify(c.json));
c = await callWorker({ method: 'POST', path: '/batch/create', body: { questions: [batchQs[0]], selection: { rule: 'all-eligible' } }, env: s1Env });
check('create for the dedup batch succeeds', c.status === 200 && c.json && c.json.ok === true && JSON.stringify(c.json.agents) === JSON.stringify(['classifier', 'source-reviewer', 'solver', 'skeptic', 'general-reviewer']), JSON.stringify(c.json && c.json.agents));
seenBodies.length = 0;
t = await s1Tick();
check('dedup batch tick 1 runs the classifier, not the extractor', t && t.ok === true && t.agent === 'classifier', JSON.stringify(t));
t = await s1Tick();
t = await s1Tick();
const solverBody = seenBodies.find((b) => b.indexOf('You are the Solver') !== -1) || '';
const stemCount = solverBody.split('Which muscle initiates shoulder abduction?').length - 1;
check('solver prompt in a batch carries the question stem exactly once (no text duplication)', stemCount === 1, 'count=' + stemCount);
// Defensive skip: a batch created before S1 may still list the
// extractor — the tick must skip it without a model call.
let s1Rec = JSON.parse(await s1Kv.get('batch:' + (await s1Kv.get('batch:active'))));
s1Rec.agentIds = ['extractor'].concat(s1Rec.agentIds);
s1Rec.pos = { qi: 0, ai: 0 };
await s1Kv.put('batch:' + s1Rec.id, JSON.stringify(s1Rec));
seenUrls.length = 0;
t = await s1Tick();
s1Rec = JSON.parse(await s1Kv.get('batch:' + s1Rec.id));
check('tick skips a listed extractor step without a model call', t && t.ok === true && t.skipped === true && t.agent === 'extractor' && seenUrls.filter((u) => u.indexOf('generateContent') !== -1).length === 0 && s1Rec.pos.ai === 1, JSON.stringify(t) + ' pos=' + JSON.stringify(s1Rec.pos));

// 15. Speedup S2: reporter once per batch + skeptic wiring fix.
//     The reporter runs once at batch end (not per question); the
//     per-question summary is derived from the recorded decisions;
//     the skeptic gets the solver's answer to check.
const s2Kv = mockKv();
const s2Env = { MSK_GUARD_KV: s2Kv, GEMINI_API_KEY: 'env-key-123' };
const s2Tick = () => worker.scheduled({ cron: '* * * * *' }, s2Env, {});
c = await callWorker({ method: 'POST', path: '/batch/create', body: { questions: [{ qid: 'BATCH-S2', question: 'BATCH-S2\nWhich muscle initiates shoulder abduction?\nA) Supraspinatus\nB) Deltoid', originalFile: 'Upper limb test.pdf', sourceType: 'mock', curriculumExcerptMissing: true, curriculumVersion: '2026-12-03', optionCount: 2 }], selection: { rule: 'all-eligible' } }, env: s2Env });
check('S2 batch create succeeds with 5 agents, no reporter', c.status === 200 && c.json && c.json.ok === true && JSON.stringify(c.json.agents) === JSON.stringify(['classifier', 'source-reviewer', 'solver', 'skeptic', 'general-reviewer']), JSON.stringify(c.json && c.json.agents));
// The skeptic must receive the solver's answer: stub the solver to
// answer B with a reason, then read the skeptic's prompt body.
seenBodies.length = 0;
fetchBehaviour = (url, init) => {
  const body = (init && init.body) ? String(init.body) : '';
  if (body.indexOf('You are the Solver') !== -1) return geminiText('{"answer":"B","reason":"the excerpt points at the deltoid","verified":true,"confidence":88}');
  if (body.indexOf('You are the Reporter') !== -1) return geminiText('{"perQuestion":[],"report":"# تقرير الدفعة\\n\\nسؤال واحد خلص.","confidence":100}');
  return geminiOk();
};
for (let i = 0; i < 4; i++) { t = await s2Tick(); }
const skepticBody = seenBodies.find((b) => b.indexOf('You are the Skeptic') !== -1) || '';
check('skeptic prompt in a batch carries the solver answer to check', skepticBody.indexOf('solverAnswer') !== -1 && skepticBody.indexOf('\\"answer\\":\\"B\\"') !== -1 && skepticBody.indexOf('the excerpt points at the deltoid') !== -1, skepticBody.slice(0, 200));
// Tick 5 is the general-reviewer (no model call — the question is
// done); tick 6 is the batch-end reporter; tick 7 is the finished
// no-op.
t = await s2Tick();
t = await s2Tick();
check('batch-end reporter tick writes the report and finishes the batch', t && t.ok === true && t.finished === true && t.reportDone === true, JSON.stringify(t));
t = await s2Tick();
check('tick after the report is a no-op (batch finished)', t && t.ok === true && t.noop === true && t.reason === 'batch finished', JSON.stringify(t));
c = await callWorker({ method: 'GET', path: '/batch/status', env: s2Env });
check('S2 batch record carries reportStatus done + the report text', c.status === 200 && c.json && c.json.batch.reportStatus === 'done' && c.json.batch.report && c.json.batch.report.report.indexOf('تقرير الدفعة') !== -1, JSON.stringify(c.json && c.json.batch && { reportStatus: c.json.batch.reportStatus }));
check('S2 batch per-question summary carries the solver answer + options flag', c.status === 200 && c.json && c.json.questions[0].perQuestion && c.json.questions[0].perQuestion.qid === 'BATCH-S2' && c.json.questions[0].perQuestion.solutionConfirmed === true && c.json.questions[0].perQuestion.verified && c.json.questions[0].perQuestion.verified.options === false, JSON.stringify(c.json && c.json.questions && c.json.questions[0].perQuestion));
fetchBehaviour = null;

// Defensive skip: a batch created before S2 may still list the
// reporter per question — the tick must skip it without a model
// call, and still record the outcome + per-question summary when
// it was the question's last step.
const s2bKv = mockKv();
const s2bEnv = { MSK_GUARD_KV: s2bKv, GEMINI_API_KEY: 'env-key-123' };
const s2bTick = () => worker.scheduled({ cron: '* * * * *' }, s2bEnv, {});
c = await callWorker({ method: 'POST', path: '/batch/create', body: { questions: [{ qid: 'BATCH-S2B', question: 'BATCH-S2B\nQ?\nA) x\nB) y', originalFile: 'f.pdf', sourceType: 'mock', curriculumExcerptMissing: true, curriculumVersion: '2026-12-03', optionCount: 2 }], selection: { rule: 'all-eligible' } }, env: s2bEnv });
let s2bRec = JSON.parse(await s2bKv.get('batch:' + (await s2bKv.get('batch:active'))));
s2bRec.agentIds = ['classifier', 'source-reviewer', 'solver', 'skeptic', 'general-reviewer', 'reporter'];
s2bRec.pos = { qi: 0, ai: 5 };
await s2bKv.put('batch:' + s2bRec.id, JSON.stringify(s2bRec));
// The first 5 steps are already recorded, so the outcome is
// derivable when the reporter step is skipped.
const s2bQs = JSON.parse(await s2bKv.get('batch:' + s2bRec.id + ':q:BATCH-S2B'));
s2bQs.decisions = ['classifier', 'source-reviewer', 'solver', 'skeptic', 'general-reviewer'].map((a) => ({ agent: a, decision: 'ok', confidence: 90, result: a === 'solver' ? { answer: 'A', verified: true } : {} }));
await s2bKv.put('batch:' + s2bRec.id + ':q:BATCH-S2B', JSON.stringify(s2bQs));
seenUrls.length = 0;
t = await s2bTick();
s2bRec = JSON.parse(await s2bKv.get('batch:' + s2bRec.id));
const s2bQsAfter = JSON.parse(await s2bKv.get('batch:' + s2bRec.id + ':q:BATCH-S2B'));
check('tick skips a listed reporter step without a model call', t && t.ok === true && t.skipped === true && t.agent === 'reporter' && seenUrls.filter((u) => u.indexOf('generateContent') !== -1).length === 0, JSON.stringify(t));
check('skipped reporter still records the outcome + per-question summary', !!s2bQsAfter.outcome && !!s2bQsAfter.perQuestion && s2bQsAfter.perQuestion.qid === 'BATCH-S2B' && s2bRec.pos.qi === 1, JSON.stringify({ outcome: !!s2bQsAfter.outcome, perQuestion: !!s2bQsAfter.perQuestion, pos: s2bRec.pos }));

// Report retry: the reporter fails 3 times, then the report is
// 'error' and the batch finishes anyway (per-question summaries
// are already stored).
const s2cKv = mockKv();
const s2cEnv = { MSK_GUARD_KV: s2cKv, GEMINI_API_KEY: 'env-key-123' };
const s2cTick = () => worker.scheduled({ cron: '* * * * *' }, s2cEnv, {});
c = await callWorker({ method: 'POST', path: '/batch/create', body: { questions: [{ qid: 'BATCH-S2C', question: 'BATCH-S2C\nQ?\nA) x\nB) y', originalFile: 'f.pdf', sourceType: 'mock', curriculumExcerptMissing: true, curriculumVersion: '2026-12-03', optionCount: 2 }], selection: { rule: 'all-eligible' } }, env: s2cEnv });
for (let i = 0; i < 3; i++) { t = await s2cTick(); }
fetchBehaviour = (url, init) => {
  const body = (init && init.body) ? String(init.body) : '';
  if (body.indexOf('You are the Reporter') !== -1) throw new Error('network down');
  return geminiOk();
};
// Ticks 4-5 are the skeptic + general-reviewer; ticks 6-8 are the
// three reporter attempts.
t = await s2cTick();
t = await s2cTick();
t = await s2cTick();
check('reporter failure 1 records a report attempt, batch stays active', t && t.ok === true && t.reportFailed === true && t.attempts === 1, JSON.stringify(t));
t = await s2cTick();
check('reporter failure 2 records attempt 2', t && t.ok === true && t.reportFailed === true && t.attempts === 2, JSON.stringify(t));
t = await s2cTick();
check('reporter failure 3 marks the report error and finishes the batch anyway', t && t.ok === true && t.reportFailed === true && t.attempts === 3, JSON.stringify(t));
fetchBehaviour = null;
c = await callWorker({ method: 'GET', path: '/batch/status', env: s2cEnv });
check('failed report batch is finished with reportStatus error + error recorded', c.status === 200 && c.json && c.json.batch.status === 'finished' && c.json.batch.reportStatus === 'error' && !!c.json.batch.reportError && !!c.json.questions[0].perQuestion, JSON.stringify(c.json && c.json.batch && { status: c.json.batch.status, reportStatus: c.json.batch.reportStatus }));

// Disabled reporter: the report is 'skipped' and the batch finishes.
const s2dKv = mockKv();
const s2dEnv = { MSK_GUARD_KV: s2dKv, GEMINI_API_KEY: 'env-key-123' };
const s2dTick = () => worker.scheduled({ cron: '* * * * *' }, s2dEnv, {});
c = await callWorker({ method: 'POST', path: '/batch/create', body: { questions: [{ qid: 'BATCH-S2D', question: 'BATCH-S2D\nQ?\nA) x\nB) y', originalFile: 'f.pdf', sourceType: 'mock', curriculumExcerptMissing: true, curriculumVersion: '2026-12-03', optionCount: 2 }], selection: { rule: 'all-eligible' }, disabledAgents: ['reporter'] }, env: s2dEnv });
for (let i = 0; i < 3; i++) { t = await s2dTick(); }
// Ticks 4-5 are the skeptic + general-reviewer; tick 6 is the
// (disabled) report step.
t = await s2dTick();
t = await s2dTick();
t = await s2dTick();
check('disabled reporter skips the report and finishes the batch', t && t.ok === true && t.finished === true && t.reportSkipped === true, JSON.stringify(t));
c = await callWorker({ method: 'GET', path: '/batch/status', env: s2dEnv });
check('disabled reporter batch has reportStatus skipped', c.status === 200 && c.json && c.json.batch.reportStatus === 'skipped', JSON.stringify(c.json && c.json.batch && c.json.batch.reportStatus));

c = await callWorker({ method: 'GET', path: '/', env: s2Env });
check('GET / reports the batch-end reporter', c.status === 200 && c.json && c.json.batch && c.json.batch.reporter === 'once per batch, at batch end (not per question)', JSON.stringify(c.json && c.json.batch));

// 17. Speedup S3: multi-model split on Groq (measured 2026-12-05).
//     Classifier + excerpt-grounded solver run on qwen -> 20b ->
//     120b; solver without an excerpt and every other agent stay on
//     120b; guard caps are per model; a per-model token cap
//     (200k/day/model/key) bounds each model on each key
//     separately (TPD per model per account, unverified live).
function groqModelsSent() {
  const models = [];
  seenBodies.forEach((b) => {
    try { const parsed = JSON.parse(b); if (typeof parsed.model === 'string') models.push(parsed.model); } catch (e) { /* not a model body */ }
  });
  return models;
}
function groq502() {
  return new Response(JSON.stringify({ error: { message: 'model overloaded', type: 'server_error' } }), { status: 502, headers: { 'content-type': 'application/json' } });
}

// Classifier runs on qwen (split primary, cheapest).
fetchBehaviour = (url) => String(url).indexOf('api.groq.com') !== -1 ? openAiOk() : geminiOk();
seenBodies.length = 0;
r = await runAgent('classifier', { ip: '127.0.0.17', env: { GROQ_API_KEY: 'groq-key-1' }, body: { provider: 'groq', input: { question: 'Q?' } } });
check('classifier on groq runs on qwen (split primary, cheapest)', r.status === 200 && r.json.provider === 'groq' && r.json.model === 'qwen/qwen3.8-27b', 'status=' + r.status + ' model=' + r.json.model);
check('classifier groq call actually sent qwen', groqModelsSent().join(',') === 'qwen/qwen3.8-27b', groqModelsSent().join(','));

// In-Groq failover: qwen 502 -> 20b in the same run.
fetchBehaviour = (url, init) => {
  if (String(url).indexOf('api.groq.com') !== -1) {
    let sent = null;
    try { sent = JSON.parse(String((init && init.body) || '{}')).model; } catch (e) { sent = null; }
    if (sent === 'qwen/qwen3.8-27b') return groq502();
    return openAiOk();
  }
  return geminiOk();
};
seenBodies.length = 0;
r = await runAgent('classifier', { ip: '127.0.0.17', env: { GROQ_API_KEY: 'groq-key-1' }, body: { provider: 'groq', input: { question: 'Q?' } } });
check('qwen 502 fails over to 20b in the same run', r.status === 200 && r.json.model === 'openai/gpt-oss-20b', 'status=' + r.status + ' model=' + r.json.model);
check('failover trace lists the failed qwen attempt before the 20b success', Array.isArray(r.json.attempts) && r.json.attempts.some((a) => a.provider === 'groq' && a.model === 'qwen/qwen3.8-27b' && a.ok === false) && r.json.attempts.some((a) => a.provider === 'groq' && a.model === 'openai/gpt-oss-20b' && a.ok === true), JSON.stringify(r.json.attempts));
check('failover tried qwen then 20b, in order', groqModelsSent().join(',') === 'qwen/qwen3.8-27b,openai/gpt-oss-20b', groqModelsSent().join(','));

// Double failover: qwen + 20b 502 -> 120b.
fetchBehaviour = (url, init) => {
  if (String(url).indexOf('api.groq.com') !== -1) {
    let sent = null;
    try { sent = JSON.parse(String((init && init.body) || '{}')).model; } catch (e) { sent = null; }
    if (sent === 'openai/gpt-oss-120b') return openAiOk();
    return groq502();
  }
  return geminiOk();
};
seenBodies.length = 0;
r = await runAgent('classifier', { ip: '127.0.0.17', env: { GROQ_API_KEY: 'groq-key-1' }, body: { provider: 'groq', input: { question: 'Q?' } } });
check('qwen + 20b 502 fail over to 120b in the same run', r.status === 200 && r.json.model === 'openai/gpt-oss-120b', 'status=' + r.status + ' model=' + r.json.model);
check('double failover tried qwen then 20b then 120b, in order', groqModelsSent().join(',') === 'qwen/qwen3.8-27b,openai/gpt-oss-20b,openai/gpt-oss-120b', groqModelsSent().join(','));

// All three models failing: one provider-level attempt, not three.
fetchBehaviour = (url) => String(url).indexOf('api.groq.com') !== -1 ? groq502() : geminiOk();
r = await runAgent('classifier', { ip: '127.0.0.17', env: { GROQ_API_KEY: 'groq-key-1' }, body: { provider: 'groq', input: { question: 'Q?' } } });
check('all three groq models failing returns 502 MODEL_ERROR', r.status === 502 && r.json.error === 'MODEL_ERROR', 'status=' + r.status);
check('all-models failure lists ONE groq attempt naming all three models', Array.isArray(r.json.attempts) && r.json.attempts.length === 1 && r.json.attempts[0].provider === 'groq' && (r.json.attempts[0].detail || '').indexOf('qwen/qwen3.8-27b') !== -1 && (r.json.attempts[0].detail || '').indexOf('openai/gpt-oss-20b') !== -1 && (r.json.attempts[0].detail || '').indexOf('openai/gpt-oss-120b') !== -1, JSON.stringify(r.json.attempts));

// Solver: excerpt attached -> qwen; no excerpt -> 120b only.
fetchBehaviour = (url) => String(url).indexOf('api.groq.com') !== -1 ? openAiOk() : geminiOk();
seenBodies.length = 0;
r = await runSolver({ ip: '127.0.0.17', env: { GROQ_API_KEY: 'groq-key-1' }, body: { provider: 'groq', input: { question: 'Q?', curriculumExcerpt: 'Supraspinatus initiates abduction from 0 to 18 degrees.', curriculumCitation: 'Upper limb تجميعات.pdf p.3', curriculumVersion: '2026-12-03' } } });
check('solver WITH an excerpt runs on qwen (grounded — all correct in the A/B)', r.status === 200 && r.json.model === 'qwen/qwen3.8-27b', 'status=' + r.status + ' model=' + r.json.model);
check('solver with an excerpt still carries the excerpt in its prompt', seenBodies.join('\n').indexOf('Supraspinatus initiates abduction') !== -1, '');
seenBodies.length = 0;
r = await runSolver({ ip: '127.0.0.17', env: { GROQ_API_KEY: 'groq-key-1' }, body: { provider: 'groq', input: { question: 'Q?', curriculumExcerptMissing: true, curriculumVersion: '2026-12-03' } } });
check('solver WITHOUT an excerpt stays on 120b (smaller models fabricate verification when ungrounded)', r.status === 200 && r.json.model === 'openai/gpt-oss-120b', 'status=' + r.status + ' model=' + r.json.model);
check('solver without an excerpt never calls a smaller groq model', groqModelsSent().every((m) => m === 'openai/gpt-oss-120b'), groqModelsSent().join(','));

// Review fixes: the measurement-only body.groqModel override is
// gone — a solver without an excerpt must stay on 120b even when a
// caller asks for a smaller model in the body.
seenBodies.length = 0;
r = await runSolver({ ip: '127.0.0.17', env: { GROQ_API_KEY: 'groq-key-1' }, body: { provider: 'groq', groqModel: 'qwen/qwen3.8-27b', input: { question: 'Q?', curriculumExcerptMissing: true } } });
check('body.groqModel is ignored: solver without an excerpt still stays on 120b', r.status === 200 && r.json.model === 'openai/gpt-oss-120b', 'status=' + r.status + ' model=' + r.json.model);
check('ignored groqModel never reaches groq (only 120b is sent)', groqModelsSent().every((m) => m === 'openai/gpt-oss-120b'), groqModelsSent().join(','));

// Unmeasured agents stay on 120b.
r = await runAgent('source-reviewer', { ip: '127.0.0.17', env: { GROQ_API_KEY: 'groq-key-1' }, body: { provider: 'groq', input: { question: 'Q?', originalFile: 'f.pdf', sourceType: 'mock' } } });
check('source-reviewer (unmeasured) stays on 120b', r.status === 200 && r.json.model === 'openai/gpt-oss-120b', 'status=' + r.status + ' model=' + r.json.model);
r = await runAgent('skeptic', { ip: '127.0.0.17', env: { GROQ_API_KEY: 'groq-key-1' }, body: { provider: 'groq', input: { question: 'Q?' } } });
check('skeptic (unmeasured) stays on 120b', r.status === 200 && r.json.model === 'openai/gpt-oss-120b', 'status=' + r.status + ' model=' + r.json.model);

// Per-model cap: a capped qwen does not block 20b.
const s3Kv = mockKv();
await s3Kv.put('guard:count:groq:qwen:' + today, '1000');
fetchBehaviour = (url) => String(url).indexOf('api.groq.com') !== -1 ? openAiOk() : geminiOk();
r = await runAgent('classifier', { ip: '127.0.0.17', env: { GROQ_API_KEY: 'groq-key-1', MSK_GUARD_KV: s3Kv }, body: { provider: 'groq', input: { question: 'Q?' } } });
check('capped qwen does not block 20b (per-model caps)', r.status === 200 && r.json.model === 'openai/gpt-oss-20b', 'status=' + r.status + ' model=' + r.json.model);
check('capped qwen attempt is recorded in the trace', Array.isArray(r.json.attempts) && r.json.attempts.some((a) => a.provider === 'groq' && a.model === 'qwen/qwen3.8-27b' && a.ok === false && a.error === 'DAILY_CAP_REACHED'), JSON.stringify(r.json.attempts));

// Per-model token cap: a capped 120b does not block qwen on the same key.
const s3TokKv = mockKv();
await s3TokKv.put('guard:tokens:groq:120b:' + today, '200000');
seenUrls.length = 0;
r = await runAgent('classifier', { ip: '127.0.0.17', env: { GROQ_API_KEY: 'groq-key-1', MSK_GUARD_KV: s3TokKv }, body: { provider: 'groq', input: { question: 'Q?' } } });
check('per-model token cap: slot-0 120b at 200k does not block slot-0 qwen', r.status === 200 && r.json.model === 'qwen/qwen3.8-27b' && r.json.keySlot === 0, 'status=' + r.status + ' model=' + (r.json && r.json.model) + ' keySlot=' + (r.json && r.json.keySlot));
check('per-model token cap: the qwen call records tokens against the qwen key, slot-0 120b untouched', (await s3TokKv.get('guard:tokens:groq:qwen:' + today)) === '180' && (await s3TokKv.get('guard:tokens:groq:120b:' + today)) === '200000', 'qwen=' + await s3TokKv.get('guard:tokens:groq:qwen:' + today) + ' slot0 120b=' + await s3TokKv.get('guard:tokens:groq:120b:' + today));

// All three models at their token cap on one key block the chain, without a call.
await s3TokKv.put('guard:tokens:groq:20b:' + today, '200000');
await s3TokKv.put('guard:tokens:groq:qwen:' + today, '200000');
seenUrls.length = 0;
r = await runAgent('classifier', { ip: '127.0.0.17', env: { GROQ_API_KEY: 'groq-key-1', MSK_GUARD_KV: s3TokKv }, body: { provider: 'groq', input: { question: 'Q?' } } });
check('all three models at their token cap block the chain (429, no groq call)', r.status === 429 && r.json.error === 'DAILY_CAP_REACHED', 'status=' + r.status + ' ' + JSON.stringify(r.json).slice(0, 200));
check('token-cap block never calls groq', seenUrls.every((u) => u.indexOf('api.groq.com') === -1), seenUrls.join(' | '));

// Per-model token cap: slot-0 120b at 200k does not block slot-0 qwen.
const s3Tok2Kv = mockKv();
await s3Tok2Kv.put('guard:tokens:groq:120b:' + today, '200000');
seenUrls.length = 0;
r = await runAgent('classifier', { ip: '127.0.0.17', env: { GROQ_API_KEY: 'groq-key-1', GROQ_API_KEY_2: 'groq-key-2', MSK_GUARD_KV: s3Tok2Kv }, body: { provider: 'groq', input: { question: 'Q?' } } });
check('per-model token cap: slot-0 120b at 200k does not block slot-0 qwen (call succeeds on key 1)', r.status === 200 && r.json.keySlot === 0 && r.json.model === 'qwen/qwen3.8-27b', 'status=' + r.status + ' keySlot=' + (r.json && r.json.keySlot) + ' model=' + (r.json && r.json.model));
check('per-model token cap: the slot-0 qwen call records tokens against the slot-0 qwen key, slot-0 120b untouched', (await s3Tok2Kv.get('guard:tokens:groq:qwen:' + today)) === '180' && (await s3Tok2Kv.get('guard:tokens:groq:120b:' + today)) === '200000', 'slot0 qwen=' + await s3Tok2Kv.get('guard:tokens:groq:qwen:' + today) + ' slot0 120b=' + await s3Tok2Kv.get('guard:tokens:groq:120b:' + today));
check('spending past 200,000 tokens on one key is allowed when the models differ', (await s3Tok2Kv.get('guard:tokens:groq:120b:' + today)) === '200000' && (await s3Tok2Kv.get('guard:tokens:groq:qwen:' + today)) === '180', 'total=200180');

// One model past 200,000 tokens across keys is allowed: slot-0 120b
// at cap does not block slot-1 120b (per-model cap, not per-key).
const s3TokSpreadKv = mockKv();
await s3TokSpreadKv.put('guard:tokens:groq:120b:' + today, '200000');
await s3TokSpreadKv.put('guard:tokens:groq:key2:120b:' + today, '150000');
r = await runSolver({ ip: '127.0.0.17', env: { GROQ_API_KEY: 'groq-key-1', GROQ_API_KEY_2: 'groq-key-2', MSK_GUARD_KV: s3TokSpreadKv }, body: { provider: 'groq', input: { question: 'Q?' } } });
check('one model past 200,000 tokens across keys is allowed (solver answers on key 2)', r.status === 200 && r.json.keySlot === 1 && r.json.model === 'openai/gpt-oss-120b', 'status=' + r.status + ' keySlot=' + (r.json && r.json.keySlot));
check('one model past 200,000 tokens across keys: 120b total is 350,180', (await s3TokSpreadKv.get('guard:tokens:groq:key2:120b:' + today)) === '150180' && (await s3TokSpreadKv.get('guard:tokens:groq:120b:' + today)) === '200000', 'key2 120b=' + await s3TokSpreadKv.get('guard:tokens:groq:key2:120b:' + today) + ' slot0 120b=' + await s3TokSpreadKv.get('guard:tokens:groq:120b:' + today));

// Token recording: a successful groq call records its tokens per model.
const s3RecKv = mockKv();
fetchBehaviour = (url) => String(url).indexOf('api.groq.com') !== -1 ? openAiOk() : geminiOk();
r = await runAgent('classifier', { ip: '127.0.0.17', env: { GROQ_API_KEY: 'groq-key-1', MSK_GUARD_KV: s3RecKv }, body: { provider: 'groq', input: { question: 'Q?' } } });
check('successful groq call records its tokens against its model key', r.status === 200 && (await s3RecKv.get('guard:tokens:groq:qwen:' + today)) === '180', 'tokens=' + await s3RecKv.get('guard:tokens:groq:qwen:' + today));
g = await callWorker({ method: 'GET', path: '/guard/status', env: { MSK_GUARD_KV: s3RecKv } });
check('guard status reports per-model counts + per-model token cap (1 key = 600,000 total)', g.status === 200 && g.json.providers.groq.todayCount === 1 && g.json.providers.groq.cap === 3000 && g.json.providers.groq.models && g.json.providers.groq.models.qwen.todayCount === 1 && g.json.providers.groq.models.qwen.todayTokens === 180 && g.json.providers.groq.todayTokens === 180 && g.json.providers.groq.tokenCap === 600000 && g.json.providers.groq.models['120b'].todayCount === 0 && g.json.providers.groq.models.qwen.keys && g.json.providers.groq.models.qwen.keys[0].todayTokens === 180 && g.json.providers.groq.models.qwen.keys[0].tokenCap === 200000, JSON.stringify(g.json.providers.groq));

// /guard/status shows per-model token counts with two keys.
const s3Stat2Kv = mockKv();
await s3Stat2Kv.put('guard:tokens:groq:qwen:' + today, '100000');
await s3Stat2Kv.put('guard:tokens:groq:key2:qwen:' + today, '50000');
g = await callWorker({ method: 'GET', path: '/guard/status', env: { GROQ_API_KEY: 'groq-key-1', GROQ_API_KEY_2: 'groq-key-2', MSK_GUARD_KV: s3Stat2Kv } });
check('guard status shows per-model token counts and a 1,200,000 total cap with two keys', g.status === 200 && g.json.providers.groq.models && g.json.providers.groq.models.qwen.keys && g.json.providers.groq.models.qwen.keys[0].todayTokens === 100000 && g.json.providers.groq.models.qwen.keys[0].tokenCap === 200000 && g.json.providers.groq.models.qwen.keys[1].todayTokens === 50000 && g.json.providers.groq.models.qwen.keys[1].tokenCap === 200000 && g.json.providers.groq.models.qwen.todayTokens === 150000 && g.json.providers.groq.todayTokens === 150000 && g.json.providers.groq.tokenCap === 1200000, JSON.stringify(g.json.providers.groq));

// /guard/cap per model: one model, all models, invalid model, clear.
const s3CapKv = mockKv();
g = await callWorker({ method: 'POST', path: '/guard/cap', body: { provider: 'groq', model: 'qwen', cap: 5 }, env: { MSK_GUARD_KV: s3CapKv } });
check('POST /guard/cap with a model sets that model cap only', g.status === 200 && g.json.ok === true && g.json.cap === 5 && g.json.perModel === true && g.json.override === true, 'status=' + g.status + ' ' + JSON.stringify(g.json));
g = await callWorker({ method: 'GET', path: '/guard/status', env: { MSK_GUARD_KV: s3CapKv } });
check('status shows the qwen override (5) while other models keep 1000', g.status === 200 && g.json.providers.groq.models && g.json.providers.groq.models.qwen.cap === 5 && g.json.providers.groq.models['20b'].cap === 1000 && g.json.providers.groq.cap === 2005, JSON.stringify(g.json.providers.groq));
await s3CapKv.put('guard:count:groq:qwen:' + today, '5');
r = await runAgent('classifier', { ip: '127.0.0.17', env: { GROQ_API_KEY: 'groq-key-1', MSK_GUARD_KV: s3CapKv }, body: { provider: 'groq', input: { question: 'Q?' } } });
check('per-model cap override is enforced: capped qwen fails over to 20b', r.status === 200 && r.json.model === 'openai/gpt-oss-20b', 'status=' + r.status + ' model=' + r.json.model);
g = await callWorker({ method: 'POST', path: '/guard/cap', body: { provider: 'groq', cap: 7 }, env: { MSK_GUARD_KV: s3CapKv } });
check('POST /guard/cap without a model sets all three models caps', g.status === 200 && g.json.ok === true && g.json.cap === 7 && g.json.perModel === true, JSON.stringify(g.json));
g = await callWorker({ method: 'GET', path: '/guard/status', env: { MSK_GUARD_KV: s3CapKv } });
check('status shows all three models at 7 after the no-model cap', g.status === 200 && g.json.providers.groq.models && g.json.providers.groq.models.qwen.cap === 7 && g.json.providers.groq.models['20b'].cap === 7 && g.json.providers.groq.models['120b'].cap === 7 && g.json.providers.groq.cap === 21, JSON.stringify(g.json.providers.groq));
g = await callWorker({ method: 'POST', path: '/guard/cap', body: { provider: 'groq', model: 'nope', cap: 5 }, env: { MSK_GUARD_KV: s3CapKv } });
check('POST /guard/cap with an unknown model returns 400 INVALID_MODEL', g.status === 400 && g.json.error === 'INVALID_MODEL', 'status=' + g.status);
g = await callWorker({ method: 'POST', path: '/guard/cap', body: { provider: 'groq', model: 'qwen', cap: null }, env: { MSK_GUARD_KV: s3CapKv } });
check('POST /guard/cap with null clears one model override', g.status === 200 && g.json.ok === true && g.json.override === false, JSON.stringify(g.json));
g = await callWorker({ method: 'GET', path: '/guard/status', env: { MSK_GUARD_KV: s3CapKv } });
check('status shows qwen back at 1000 after the clear, others still 7', g.status === 200 && g.json.providers.groq.models && g.json.providers.groq.models.qwen.cap === 1000 && g.json.providers.groq.models['20b'].cap === 7, JSON.stringify(g.json.providers.groq));

// Cross-provider failover preserved: a fully failed groq chain
// fails over to the next provider.
fetchBehaviour = (url) => {
  if (String(url).indexOf('openrouter.ai/api/v1/models') !== -1) return openRouterModels();
  if (String(url).indexOf('openrouter.ai') !== -1) return openAiOk();
  if (String(url).indexOf('api.groq.com') !== -1) return groq502();
  return geminiOk();
};
r = await runSolver({ ip: '127.0.0.17', env: { GROQ_API_KEY: 'groq-key-1', OPENROUTER_API_KEY: 'or-key-1' }, body: { providers: ['groq', 'openrouter'], input: { question: 'Q?' } } });
check('groq chain failing entirely fails over to openrouter', r.status === 200 && r.json.provider === 'openrouter' && r.json.decision === 'ok', 'status=' + r.status + ' provider=' + r.json.provider);
check('cross-provider failover trace lists the failed groq attempt', Array.isArray(r.json.attempts) && r.json.attempts.some((a) => a.provider === 'groq' && a.ok === false), JSON.stringify(r.json.attempts));
fetchBehaviour = null;

// GET / + GET /agents expose the split.
c = await callWorker({ method: 'GET', path: '/', env: {} });
check('GET / reports the groq split routing + caps', c.status === 200 && c.json && c.json.groqSplit && c.json.groqSplit.models.qwen === 'qwen/qwen3.8-27b' && (c.json.groqSplit.routing.classifier || '').indexOf('qwen/qwen3.8-27b') !== -1 && (c.json.groqSplit.routing.solverWithoutExcerpt || '').indexOf('only') !== -1 && c.json.groqSplit.requestCapPerModel === 1000 && c.json.groqSplit.tokenCapPerModel === 200000 && c.json.groqSplit.tokenCapTotal === 600000, JSON.stringify(c.json && c.json.groqSplit));
c = await callWorker({ method: 'GET', path: '/agents', env: {} });
const groqEntry = c.json && c.json.providers && c.json.providers.find((p) => p.id === 'groq');
check('GET /agents lists the three groq models with per-model caps', !!groqEntry && Array.isArray(groqEntry.models) && groqEntry.models.length === 3 && groqEntry.models.every((m) => m.dailyCap === 1000) && groqEntry.dailyCapPerModel === true && groqEntry.tokenCapPerModel === 200000 && groqEntry.tokenCapTotal === 600000, JSON.stringify(groqEntry));

// The split routes inside the Worker, so the batch tick gets the
// same routing as a manual run (there is no per-run model override
// anymore — the tick never passed one).
const s3BatchKv = mockKv();
const s3BatchEnv = { MSK_GUARD_KV: s3BatchKv, GROQ_API_KEY: 'groq-key-1' };
const s3BatchTick = () => worker.scheduled({ cron: '* * * * *' }, s3BatchEnv, {});
fetchBehaviour = (url, init) => {
  const body = (init && init.body) ? String(init.body) : '';
  if (body.indexOf('You are the Reporter') !== -1) return geminiText('{"perQuestion":[],"report":"# تقرير الدفعة\\n\\nخلصت.","confidence":100}');
  if (String(url).indexOf('api.groq.com') !== -1) return openAiOk();
  return geminiOk();
};
c = await callWorker({ method: 'POST', path: '/batch/create', body: { questions: [
  { qid: 'BATCH-S3-1', question: 'BATCH-S3-1\nWhich muscle initiates shoulder abduction?\nA) Supraspinatus\nB) Deltoid', originalFile: 'Upper limb test.pdf', sourceType: 'mock', curriculumExcerpt: 'Supraspinatus initiates abduction from 0 to 18 degrees.', curriculumCitation: 'Upper limb تجميعات.pdf p3', curriculumVersion: '2026-12-03' },
  { qid: 'BATCH-S3-2', question: 'BATCH-S3-2\nWhich nerve supplies the deltoid?\nA) Axillary\nB) Radial', originalFile: 'Upper limb test.pdf', sourceType: 'mock', curriculumExcerptMissing: true, curriculumVersion: '2026-12-03' }
], selection: { rule: 'all-eligible' }, provider: 'groq' }, env: s3BatchEnv });
check('S3 batch create with provider groq succeeds', c.status === 200 && c.json && c.json.ok === true, 'status=' + c.status + ' ' + JSON.stringify(c.json));
let s3Done = false;
for (let i = 0; i < 15 && !s3Done; i++) {
  t = await s3BatchTick();
  const st = await callWorker({ method: 'GET', path: '/batch/status', env: s3BatchEnv });
  s3Done = !!(st.json && st.json.batch && st.json.batch.status === 'finished');
}
c = await callWorker({ method: 'GET', path: '/batch/sync', env: s3BatchEnv });
const s3q1 = c.json && c.json.questions && c.json.questions.find((q) => q.qid === 'BATCH-S3-1');
const s3q2 = c.json && c.json.questions && c.json.questions.find((q) => q.qid === 'BATCH-S3-2');
const s3model = (q, agent) => { const d = (q && q.decisions || []).find((x) => x.agent === agent); return d ? d.model : null; };
check('batch classifier runs on qwen (both questions)', s3model(s3q1, 'classifier') === 'qwen/qwen3.8-27b' && s3model(s3q2, 'classifier') === 'qwen/qwen3.8-27b', JSON.stringify([s3model(s3q1, 'classifier'), s3model(s3q2, 'classifier')]));
check('batch solver WITH an excerpt runs on qwen', s3model(s3q1, 'solver') === 'qwen/qwen3.8-27b', String(s3model(s3q1, 'solver')));
check('batch solver WITHOUT an excerpt stays on 120b', s3model(s3q2, 'solver') === 'openai/gpt-oss-120b', String(s3model(s3q2, 'solver')));
check('batch source-reviewer + skeptic stay on 120b (unmeasured)', s3model(s3q1, 'source-reviewer') === 'openai/gpt-oss-120b' && s3model(s3q1, 'skeptic') === 'openai/gpt-oss-120b', JSON.stringify([s3model(s3q1, 'source-reviewer'), s3model(s3q1, 'skeptic')]));
check('S3 batch finished with its report', s3Done === true, String(s3Done));
fetchBehaviour = null;

// 18. Speedup S4: prompt compression + reason cap (measured 2026-12-05).
//     The wording is compressed by removing redundancy only — no rule,
//     threshold, chapter, output field, or decision meaning changed.
//     Measured on fixed inputs (same as the measurement script):
//     BEFORE total 21,591 chars (~5,398 est tokens) -> AFTER 19,873
//     chars (~4,970 est tokens): -1,718 chars (-8.0%). Per agent:
//     extractor 3269->2834, classifier 3227->2978, solver 4187->3926,
//     skeptic 3529->3288, source-reviewer 4249->4012, reporter 3130->2835.
//     The live A/B (quality + completion saving from the reason cap)
//     runs AFTER merge + deploy — it cannot run pre-merge because the
//     Worker only serves the current prompts and there is no API field
//     to inject a custom prompt. These checks prove the wording
//     preservation structurally; the length checks fail on the old code.
const s4Question = 'Which muscle initiates shoulder abduction from 0 to 18 degrees?\nA) Supraspinatus\nB) Deltoid\nC) Teres minor\nD) Infraspinatus';
const s4Excerpt = 'Supraspinatus initiates abduction from 0 to 18 degrees.';
const s4Citation = 'Upper limb تجميعات.pdf p.3';
function s4PromptText() {
  try {
    var b = JSON.parse(seenBodies[0]);
    return b.contents[0].parts[0].text;
  } catch (e) { return seenBodies.join('\n'); }
}
async function s4Capture(agent, input) {
  seenBodies.length = 0;
  var res = await runAgent(agent, { ip: '127.0.0.18', env: { GEMINI_API_KEY: 'env-key-123' }, body: { input: input } });
  if (res.status !== 200) throw new Error(agent + ' run failed: ' + res.status);
  return s4PromptText();
}
const s4Prompts = {};
s4Prompts.extractor = await s4Capture('extractor', { text: 'Q1. Which muscle initiates shoulder abduction?\nA) Supraspinatus B) Deltoid C) Teres minor D) Infraspinatus', originalFile: 'UPPER LIMB MCQS.pdf' });
s4Prompts.classifier = await s4Capture('classifier', { question: s4Question });
s4Prompts.solver = await s4Capture('solver', { question: s4Question, curriculumExcerpt: s4Excerpt, curriculumCitation: s4Citation, curriculumVersion: '2026-12-03' });
s4Prompts.skeptic = await s4Capture('skeptic', { question: s4Question, solverAnswer: { answer: 'A', reason: 'curriculum supports it', verified: true, verification: 'curriculum' }, curriculumExcerpt: s4Excerpt, curriculumCitation: s4Citation, curriculumVersion: '2026-12-03' });
s4Prompts['source-reviewer'] = await s4Capture('source-reviewer', { question: s4Question, originalFile: 'UPPER LIMB MCQS.pdf', sourceType: 'mock', curriculumExcerpt: s4Excerpt, curriculumCitation: s4Citation, curriculumVersion: '2026-12-03' });
s4Prompts.reporter = await s4Capture('reporter', { questions: [{ qid: 'T-001', status: 'verified' }], decisions: [] });
// Reason cap (proposal #6): every prompt carries it.
for (const a of Object.keys(s4Prompts)) {
  check('S4 reason cap is in the ' + a + ' prompt (reason ≤ 40 words)', s4Prompts[a].indexOf('keep it to 40 words or fewer') !== -1, s4Prompts[a].slice(0, 200));
}
// DM-007 dedup (proposal #7): the line is not injected anywhere, but
// its substance survives via the shared block in every prompt.
for (const a of Object.keys(s4Prompts)) {
  check('S4 DM-007 line is not injected into the ' + a + ' prompt', s4Prompts[a].indexOf('DM-007') === -1, '');
  check('S4 human-approval rule still reaches the ' + a + ' prompt via the shared block', s4Prompts[a].indexOf('Final approval is always') !== -1 && s4Prompts[a].indexOf('human (the team + Dr Omar)') !== -1, '');
}
// Every other applicable DM rule's substance is still in each prompt.
check('S4 extractor keeps DM-003 + DM-004 substance, not DM-001/DM-002', s4Prompts.extractor.indexOf('Every question records its original file') !== -1 && s4Prompts.extractor.indexOf('Mechanical PDF extraction with regex is REJECTED') !== -1 && s4Prompts.extractor.indexOf('DM-001') === -1 && s4Prompts.extractor.indexOf('DM-002') === -1, '');
check('S4 classifier keeps DM-003 substance, not DM-001/DM-002', s4Prompts.classifier.indexOf('Every question records its original file') !== -1 && s4Prompts.classifier.indexOf('DM-001') === -1 && s4Prompts.classifier.indexOf('DM-002') === -1, '');
check('S4 solver keeps DM-001 + DM-002 + DM-006 substance', s4Prompts.solver.indexOf('missing options completed with a logical option') !== -1 && s4Prompts.solver.indexOf('Old-curriculum questions are filtered out') !== -1 && s4Prompts.solver.indexOf('counts as an answer source but is NOT trusted') !== -1, '');
check('S4 skeptic keeps DM-001 substance, not DM-002', s4Prompts.skeptic.indexOf('missing options completed with a logical option') !== -1 && s4Prompts.skeptic.indexOf('DM-002') === -1, '');
check('S4 source-reviewer keeps DM-002 + DM-003 + DM-005 substance', s4Prompts['source-reviewer'].indexOf('Old-curriculum questions are filtered out') !== -1 && s4Prompts['source-reviewer'].indexOf('Every question records its original file') !== -1 && s4Prompts['source-reviewer'].indexOf('Same idea, different wording') !== -1, '');
check('S4 reporter has no decision-memory block at all (its only rule was DM-007)', s4Prompts.reporter.indexOf('Decision-memory rules') === -1, '');
// Output shapes and load-bearing content are unchanged.
check('S4 classifier still lists all 15 UL chapters in Dr Omar\'s order', ['Bones', 'Pectoral Ms', 'Back Ms', 'Scapular Ms', 'Serratus & Arm Ms', 'Flexors of FA', 'Extensors of FA', 'Hand Ms', 'Joints', 'Arteries', 'Veins', 'Lymphatics', 'Nerves & Dermatomes', 'Specials', 'Surface anatomy &', 'clinical & N injuries'].every((c) => s4Prompts.classifier.indexOf(c) !== -1) && s4Prompts.classifier.indexOf('Nerve injuries go in the last chapter') !== -1, '');
check('S4 skeptic still carries the break types + solutionVerified', s4Prompts.skeptic.indexOf('unsupported-or-wrong-answer') !== -1 && s4Prompts.skeptic.indexOf('unverified-solution') !== -1 && s4Prompts.skeptic.indexOf('solutionVerified') !== -1, '');
// Length: each prompt is shorter than the measured BEFORE length
// (threshold = BEFORE - 100 chars; the smallest measured saving is
// 237 chars, so this passes with margin and fails on the old code).
const s4Before = { extractor: 3269, classifier: 3227, solver: 4187, skeptic: 3529, 'source-reviewer': 4249, reporter: 3130 };
let s4Total = 0;
for (const a of Object.keys(s4Prompts)) {
  s4Total += s4Prompts[a].length;
  check('S4 ' + a + ' prompt is shorter than before (' + s4Prompts[a].length + ' <= ' + (s4Before[a] - 100) + ' chars)', s4Prompts[a].length <= s4Before[a] - 100, 'len=' + s4Prompts[a].length);
}
check('S4 total prompt size is shorter than before (' + s4Total + ' <= 20300 chars, was 21591)', s4Total <= 20300, 'total=' + s4Total);
// 19. Review fixes (user review of PRs #46-#49, 2026-12-05).
//     (a) verified marks come from the agent's DECISION (not from
//     "the agent ran"); (b) the batch-end reporter reads in stages
//     (10/tick) with escalation instead of hanging active forever;
//     (c) the measurement-only body.groqModel override is gone.
function fixModelResponse(init) {
  var s = String((init && init.body) || '');
  if (s.indexOf('You are the Reporter') !== -1) return geminiText('{"perQuestion":[],"report":"# تقرير الدفعة\\n\\nخلصت.","confidence":100}');
  if (s.indexOf('You are the Classifier') !== -1) return geminiText('{"limb":"UL","chapter":"Scapular Ms","status":"verified","confidence":95,"reason":"ok"}');
  if (s.indexOf('You are the Source Reviewer') !== -1) return geminiText('{"sourceType":"mock","originalFile":"Upper limb test.pdf","duplicateOf":"","verified":{"source":true,"duplicate":true,"curriculum":true},"confidence":90,"reason":"ok"}');
  if (s.indexOf('You are the Solver') !== -1) return geminiText('{"answer":"A","reason":"curriculum supports it","verified":true,"verification":"curriculum","curriculumRef":"تجميعات UL p3","confidence":90}');
  if (s.indexOf('You are the Skeptic') !== -1) return geminiText('{"verdict":"no-break","solutionVerified":true,"confidence":90,"reason":"ok"}');
  return geminiOk();
}
async function fixBatchRecord(kv) {
  var raw = await kv.get('batch:active');
  if (!raw) return null;
  return JSON.parse(await kv.get('batch:' + raw));
}

// (a) Verified marks: an 'error' source-reviewer must show NO
// source/duplicate marks; an 'ok' one shows them; a solver routed
// to 'human' shows NO curriculum/wording marks even when its result
// still carries verification: 'curriculum'.
const fixKvA = mockKv();
const fixEnvA = { MSK_GUARD_KV: fixKvA, GEMINI_API_KEY: 'env-key-123' };
const fixTickA = () => worker.scheduled({ cron: '* * * * *' }, fixEnvA, {});
let fixFailLeft = 3;
fetchBehaviour = (url, init) => {
  var s = String((init && init.body) || '');
  if (s.indexOf('You are the Source Reviewer') !== -1) {
    if (fixFailLeft > 0) { fixFailLeft--; throw new Error('network down'); }
  }
  return fixModelResponse(init);
};
c = await callWorker({ method: 'POST', path: '/batch/create', body: { questions: [batchQs[0]], selection: { rule: 'all-eligible' } }, env: fixEnvA });
check('fix batch A (error source-reviewer) created', c.status === 200 && c.json && c.json.ok === true, 'status=' + c.status);
for (let i = 0; i < 7; i++) { t = await fixTickA(); }
fetchBehaviour = null;
c = await callWorker({ method: 'GET', path: '/batch/sync', env: fixEnvA });
const fixQa = c.json && c.json.questions && c.json.questions[0];
check('error source-reviewer shows NO verified source/duplicate marks', !!fixQa && !!fixQa.perQuestion && fixQa.perQuestion.verified && fixQa.perQuestion.verified.source === false && fixQa.perQuestion.verified.duplicate === false, JSON.stringify(fixQa && fixQa.perQuestion && fixQa.perQuestion.verified));
check('error source-reviewer decision is recorded as error', !!fixQa && (fixQa.decisions || []).some((d) => d.agent === 'source-reviewer' && d.decision === 'error'), JSON.stringify(fixQa && fixQa.decisions && fixQa.decisions.map((d) => d.agent + ':' + d.decision)));

const fixKvB = mockKv();
const fixEnvB = { MSK_GUARD_KV: fixKvB, GEMINI_API_KEY: 'env-key-123' };
const fixTickB = () => worker.scheduled({ cron: '* * * * *' }, fixEnvB, {});
fetchBehaviour = (url, init) => fixModelResponse(init);
c = await callWorker({ method: 'POST', path: '/batch/create', body: { questions: [batchQs[0]], selection: { rule: 'all-eligible' } }, env: fixEnvB });
for (let i = 0; i < 5; i++) { t = await fixTickB(); }
fetchBehaviour = null;
c = await callWorker({ method: 'GET', path: '/batch/sync', env: fixEnvB });
const fixQb = c.json && c.json.questions && c.json.questions[0];
check('ok source-reviewer shows verified source + duplicate + curriculum + wording marks', !!fixQb && !!fixQb.perQuestion && fixQb.perQuestion.verified && fixQb.perQuestion.verified.source === true && fixQb.perQuestion.verified.duplicate === true && fixQb.perQuestion.verified.curriculum === true && fixQb.perQuestion.verified.wording === true, JSON.stringify(fixQb && fixQb.perQuestion && fixQb.perQuestion.verified));

const fixKvC = mockKv();
const fixEnvC = { MSK_GUARD_KV: fixKvC, GEMINI_API_KEY: 'env-key-123' };
const fixTickC = () => worker.scheduled({ cron: '* * * * *' }, fixEnvC, {});
fetchBehaviour = (url, init) => {
  var s = String((init && init.body) || '');
  if (s.indexOf('You are the Solver') !== -1) return geminiText('{"answer":"A","reason":"low confidence","verified":true,"verification":"curriculum","confidence":60}');
  return fixModelResponse(init);
};
c = await callWorker({ method: 'POST', path: '/batch/create', body: { questions: [batchQs[0]], selection: { rule: 'all-eligible' } }, env: fixEnvC });
for (let i = 0; i < 5; i++) { t = await fixTickC(); }
fetchBehaviour = null;
c = await callWorker({ method: 'GET', path: '/batch/sync', env: fixEnvC });
const fixQc = c.json && c.json.questions && c.json.questions[0];
check('human solver shows NO verified curriculum/wording marks even with verification in its result', !!fixQc && !!fixQc.perQuestion && fixQc.perQuestion.verified && fixQc.perQuestion.verified.curriculum === false && fixQc.perQuestion.verified.wording === false && fixQc.perQuestion.verified.source === true, JSON.stringify(fixQc && fixQc.perQuestion && fixQc.perQuestion.verified));
check('human solver decision is recorded as human (low confidence)', !!fixQc && (fixQc.decisions || []).some((d) => d.agent === 'solver' && d.decision === 'human'), JSON.stringify(fixQc && fixQc.decisions && fixQc.decisions.map((d) => d.agent + ':' + d.decision)));

// (b) Reporter hang: a 45-question batch finishes with the report
// done, and no tick ever reads more than 10 question records.
const fixKv45 = mockKv();
// 45 questions × 5 agents = 225 Gemini calls — above the default
// 20/day cap, so raise the test cap first (the cap itself is
// covered by the section-13 checks).
await fixKv45.put('guard:cap:gemini', '1000');
let fixQGets = 0;
let fixMaxQGets = 0;
const fixCountKv = {
  _store: fixKv45._store,
  get: async (k) => { if (String(k).indexOf(':q:') !== -1) fixQGets++; return fixKv45.get(k); },
  put: fixKv45.put,
  delete: fixKv45.delete
};
const fixEnv45c = { MSK_GUARD_KV: fixCountKv, GEMINI_API_KEY: 'env-key-123' };
const fixTick45c = () => worker.scheduled({ cron: '* * * * *' }, fixEnv45c, {});
const fixQs45 = [];
for (let i = 1; i <= 45; i++) fixQs45.push({ qid: 'FIX-45-' + String(i).padStart(3, '0'), question: 'FIX-45-' + String(i).padStart(3, '0') + '\nWhich muscle initiates shoulder abduction?\nA) Supraspinatus\nB) Deltoid', originalFile: 'Upper limb test.pdf', sourceType: 'mock', curriculumExcerpt: 'Supraspinatus initiates abduction from 0 to 18 degrees.', curriculumCitation: 'Upper limb تجميعات.pdf p3', curriculumVersion: '2026-12-03' });
fetchBehaviour = (url, init) => fixModelResponse(init);
c = await callWorker({ method: 'POST', path: '/batch/create', body: { questions: fixQs45, selection: { rule: 'all-eligible' } }, env: fixEnv45c });
check('45-question batch created', c.status === 200 && c.json && c.json.ok === true && c.json.questions === 45, 'status=' + c.status);
let fixRec45 = null;
for (let i = 0; i < 400; i++) {
  fixQGets = 0;
  t = await fixTick45c();
  if (fixQGets > fixMaxQGets) fixMaxQGets = fixQGets;
  fixRec45 = await fixBatchRecord(fixKv45);
  if (fixRec45 && fixRec45.status === 'finished') break;
}
fetchBehaviour = null;
check('45-question batch finishes with the report done', !!fixRec45 && fixRec45.status === 'finished' && fixRec45.reportStatus === 'done' && fixRec45.report && typeof fixRec45.report.report === 'string' && fixRec45.report.report.indexOf('تقرير الدفعة') !== -1, JSON.stringify(fixRec45 && { status: fixRec45.status, reportStatus: fixRec45.reportStatus }));
check('no tick ever reads more than 10 question records (staged reads)', fixMaxQGets <= 10, 'max=' + fixMaxQGets);
check('staged reads covered all 45 questions (offset + entries)', !!fixRec45 && fixRec45.reportReadOffset === 45 && Array.isArray(fixRec45.reportEntries) && fixRec45.reportEntries.length === 45, JSON.stringify(fixRec45 && { offset: fixRec45.reportReadOffset, entries: fixRec45.reportEntries && fixRec45.reportEntries.length }));

// Read failures escalate instead of hanging active forever.
const fixKvF = mockKv();
const fixEnvF = { MSK_GUARD_KV: fixKvF, GEMINI_API_KEY: 'env-key-123' };
const fixTickF = () => worker.scheduled({ cron: '* * * * *' }, fixEnvF, {});
fetchBehaviour = (url, init) => fixModelResponse(init);
c = await callWorker({ method: 'POST', path: '/batch/create', body: { questions: [batchQs[0], batchQs[1]], selection: { rule: 'all-eligible' } }, env: fixEnvF });
for (let i = 0; i < 10; i++) { t = await fixTickF(); }
let fixRecF = await fixBatchRecord(fixKvF);
check('read-failure batch reached the report phase', !!fixRecF && fixRecF.pos.qi >= 2 && fixRecF.reportStatus === 'pending', JSON.stringify(fixRecF && { pos: fixRecF.pos, reportStatus: fixRecF.reportStatus }));
// Follow-up fixes: entries are now staged at question finish, so a
// fresh batch never reads in the report phase — simulate an OLD
// batch (nothing staged) so the read phase actually has to read.
fixRecF.reportEntries = [];
fixRecF.reportReadOffset = 0;
await fixKvF.put('batch:' + fixRecF.id, JSON.stringify(fixRecF));
const fixFailKv = {
  _store: fixKvF._store,
  get: async (k) => { if (String(k).indexOf(':q:') !== -1) throw new Error('kv down'); return fixKvF.get(k); },
  put: fixKvF.put,
  delete: fixKvF.delete
};
const fixEnvFail = { MSK_GUARD_KV: fixFailKv, GEMINI_API_KEY: 'env-key-123' };
const fixTickFail = () => worker.scheduled({ cron: '* * * * *' }, fixEnvFail, {});
for (let i = 0; i < 3; i++) { t = await fixTickFail(); }
fetchBehaviour = null;
fixRecF = await fixBatchRecord(fixKvF);
check('read failures escalate the batch to reportStatus error (not stuck active)', !!fixRecF && fixRecF.reportStatus === 'error' && fixRecF.status === 'finished' && (fixRecF.reportError || '').indexOf('report read failed') !== -1, JSON.stringify(fixRecF && { reportStatus: fixRecF.reportStatus, status: fixRecF.status, reportError: fixRecF.reportError }));
c = await callWorker({ method: 'GET', path: '/batch/status', env: fixEnvF });
check('/batch/status surfaces the report error', c.status === 200 && c.json && c.json.batch && c.json.batch.reportStatus === 'error' && typeof c.json.batch.reportError === 'string' && c.json.batch.reportError.indexOf('report read failed') !== -1, JSON.stringify(c.json && c.json.batch && { reportStatus: c.json.batch.reportStatus, reportError: c.json.batch.reportError }));

// A stale report phase times out instead of hanging active forever.
const fixKvT = mockKv();
const fixEnvT = { MSK_GUARD_KV: fixKvT, GEMINI_API_KEY: 'env-key-123' };
const fixTickT = () => worker.scheduled({ cron: '* * * * *' }, fixEnvT, {});
fetchBehaviour = (url, init) => fixModelResponse(init);
c = await callWorker({ method: 'POST', path: '/batch/create', body: { questions: [batchQs[0]], selection: { rule: 'all-eligible' } }, env: fixEnvT });
for (let i = 0; i < 5; i++) { t = await fixTickT(); }
let fixRecT = await fixBatchRecord(fixKvT);
check('timeout batch reached the report phase', !!fixRecT && fixRecT.pos.qi >= 1 && fixRecT.reportStatus === 'pending', JSON.stringify(fixRecT && { pos: fixRecT.pos, reportStatus: fixRecT.reportStatus }));
fixRecT.reportStartedAt = Date.now() - 61 * 60 * 1000;
await fixKvT.put('batch:' + fixRecT.id, JSON.stringify(fixRecT));
t = await fixTickT();
fetchBehaviour = null;
fixRecT = await fixBatchRecord(fixKvT);
check('stale report phase times out to reportStatus error', !!fixRecT && fixRecT.reportStatus === 'error' && fixRecT.status === 'finished' && (fixRecT.reportError || '').indexOf('timed out') !== -1, JSON.stringify(fixRecT && { reportStatus: fixRecT.reportStatus, reportError: fixRecT.reportError }));

// 20. Follow-up fixes (user review #2, 2026-12-05): solutionConfirmed
// gating, reporter timeout reset on resume, staging at finish,
// /batch/status + /batch/sync pagination, and the 40-word reason
// cap enforced in code.

// 20a. The reason cap is enforced in code: a model reason longer
// than 40 words is stored/returned truncated to 40 words, at a
// word boundary; a short reason passes through untouched.
const fLongReason = Array.from({ length: 50 }, function (_, i) { return 'word' + (i + 1); }).join(' ');
fetchBehaviour = (url, init) => {
  var s = String((init && init.body) || '');
  if (s.indexOf('You are the Classifier') !== -1) return geminiText('{"limb":"UL","chapter":"Scapular Ms","status":"verified","confidence":95,"reason":"' + fLongReason + '"}');
  return fixModelResponse(init);
};
r = await runAgent('classifier', { ip: '127.0.0.20', env: { GEMINI_API_KEY: 'env-key-123' }, body: { input: { question: 'Q?' } } });
check('a reason longer than 40 words is truncated to 40 in the returned decision', r.status === 200 && r.json.reason && r.json.reason.split(/\s+/).length === 40 && r.json.reason.split(/\s+/)[0] === 'word1' && r.json.reason.split(/\s+/)[39] === 'word40', 'status=' + r.status + ' words=' + (r.json.reason ? r.json.reason.split(/\s+/).length : 'none'));
fetchBehaviour = (url, init) => fixModelResponse(init);
r = await runAgent('classifier', { ip: '127.0.0.21', env: { GEMINI_API_KEY: 'env-key-123' }, body: { input: { question: 'Q?' } } });
check('a short reason passes through unchanged', r.status === 200 && r.json.reason === 'ok', 'status=' + r.status + ' reason=' + r.json.reason);
fetchBehaviour = null;

// 20b. The error decision after 3 failed attempts caps its reason
// too — a long model error must not be stored whole.
const fKvErr = mockKv();
const fEnvErr = { MSK_GUARD_KV: fKvErr, GEMINI_API_KEY: 'env-key-123' };
const fTickErr = () => worker.scheduled({ cron: '* * * * *' }, fEnvErr, {});
let fErrLeft = 3;
fetchBehaviour = (url, init) => {
  if (fErrLeft > 0) { fErrLeft--; throw new Error('model exploded ' + Array.from({ length: 50 }, function () { return 'boom'; }).join(' ')); }
  return fixModelResponse(init);
};
c = await callWorker({ method: 'POST', path: '/batch/create', body: { questions: [batchQs[0]], selection: { rule: 'all-eligible' } }, env: fEnvErr });
for (let i = 0; i < 7; i++) { t = await fTickErr(); }
fetchBehaviour = null;
c = await callWorker({ method: 'GET', path: '/batch/sync', env: fEnvErr });
const fQErr = c.json && c.json.questions && c.json.questions[0];
const fErrDec = fQErr && (fQErr.decisions || []).find(function (d) { return d.agent === 'classifier' && d.decision === 'error'; });
check('error decision reason is capped at 40 words', !!fErrDec && fErrDec.reason && fErrDec.reason.split(/\s+/).length <= 40, JSON.stringify(fErrDec && fErrDec.reason && fErrDec.reason.split(/\s+/).length));

// 20c. solutionConfirmed: the skeptic must actually check the
// solution. Missing, errored, or 'human' skeptic → false; an 'ok'
// skeptic with no breaks + a verified solver → true.
const fKvSkH = mockKv();
const fEnvSkH = { MSK_GUARD_KV: fKvSkH, GEMINI_API_KEY: 'env-key-123' };
const fTickSkH = () => worker.scheduled({ cron: '* * * * *' }, fEnvSkH, {});
fetchBehaviour = (url, init) => {
  var s = String((init && init.body) || '');
  if (s.indexOf('You are the Skeptic') !== -1) return geminiText('{"verdict":"no-break","solutionVerified":true,"confidence":60,"reason":"not sure"}');
  return fixModelResponse(init);
};
c = await callWorker({ method: 'POST', path: '/batch/create', body: { questions: [batchQs[0]], selection: { rule: 'all-eligible' } }, env: fEnvSkH });
for (let i = 0; i < 6; i++) { t = await fTickSkH(); }
fetchBehaviour = null;
c = await callWorker({ method: 'GET', path: '/batch/sync', env: fEnvSkH });
const fQSkH = c.json && c.json.questions && c.json.questions[0];
check('skeptic routed to human → solutionConfirmed is false', !!fQSkH && !!fQSkH.perQuestion && fQSkH.perQuestion.solutionConfirmed === false, JSON.stringify(fQSkH && fQSkH.perQuestion && fQSkH.perQuestion.solutionConfirmed));
check('skeptic decision is recorded as human (low confidence)', !!fQSkH && (fQSkH.decisions || []).some(function (d) { return d.agent === 'skeptic' && d.decision === 'human'; }), JSON.stringify(fQSkH && fQSkH.decisions && fQSkH.decisions.map(function (d) { return d.agent + ':' + d.decision; })));

const fKvSkM = mockKv();
const fEnvSkM = { MSK_GUARD_KV: fKvSkM, GEMINI_API_KEY: 'env-key-123' };
const fTickSkM = () => worker.scheduled({ cron: '* * * * *' }, fEnvSkM, {});
fetchBehaviour = (url, init) => fixModelResponse(init);
c = await callWorker({ method: 'POST', path: '/batch/create', body: { questions: [batchQs[0]], selection: { rule: 'all-eligible' }, disabledAgents: ['skeptic'] }, env: fEnvSkM });
for (let i = 0; i < 5; i++) { t = await fTickSkM(); }
fetchBehaviour = null;
c = await callWorker({ method: 'GET', path: '/batch/sync', env: fEnvSkM });
const fQSkM = c.json && c.json.questions && c.json.questions[0];
check('missing skeptic → solutionConfirmed is false', !!fQSkM && !!fQSkM.perQuestion && fQSkM.perQuestion.solutionConfirmed === false, JSON.stringify(fQSkM && fQSkM.perQuestion && fQSkM.perQuestion.solutionConfirmed));
check('no skeptic decision is recorded when the skeptic is disabled', !!fQSkM && !(fQSkM.decisions || []).some(function (d) { return d.agent === 'skeptic'; }), JSON.stringify(fQSkM && fQSkM.decisions && fQSkM.decisions.map(function (d) { return d.agent; })));

const fKvSkE = mockKv();
const fEnvSkE = { MSK_GUARD_KV: fKvSkE, GEMINI_API_KEY: 'env-key-123' };
const fTickSkE = () => worker.scheduled({ cron: '* * * * *' }, fEnvSkE, {});
let fSkErrLeft = 3;
fetchBehaviour = (url, init) => {
  var s = String((init && init.body) || '');
  if (s.indexOf('You are the Skeptic') !== -1) {
    if (fSkErrLeft > 0) { fSkErrLeft--; throw new Error('model down'); }
  }
  return fixModelResponse(init);
};
c = await callWorker({ method: 'POST', path: '/batch/create', body: { questions: [batchQs[0]], selection: { rule: 'all-eligible' } }, env: fEnvSkE });
for (let i = 0; i < 8; i++) { t = await fTickSkE(); }
fetchBehaviour = null;
c = await callWorker({ method: 'GET', path: '/batch/sync', env: fEnvSkE });
const fQSkE = c.json && c.json.questions && c.json.questions[0];
check('errored skeptic → solutionConfirmed is false', !!fQSkE && !!fQSkE.perQuestion && fQSkE.perQuestion.solutionConfirmed === false, JSON.stringify(fQSkE && fQSkE.perQuestion && fQSkE.perQuestion.solutionConfirmed));
check('skeptic decision is recorded as error', !!fQSkE && (fQSkE.decisions || []).some(function (d) { return d.agent === 'skeptic' && d.decision === 'error'; }), JSON.stringify(fQSkE && fQSkE.decisions && fQSkE.decisions.map(function (d) { return d.agent + ':' + d.decision; })));

const fKvOk = mockKv();
const fEnvOk = { MSK_GUARD_KV: fKvOk, GEMINI_API_KEY: 'env-key-123' };
const fTickOk = () => worker.scheduled({ cron: '* * * * *' }, fEnvOk, {});
fetchBehaviour = (url, init) => fixModelResponse(init);
c = await callWorker({ method: 'POST', path: '/batch/create', body: { questions: [batchQs[0]], selection: { rule: 'all-eligible' } }, env: fEnvOk });
for (let i = 0; i < 6; i++) { t = await fTickOk(); }
fetchBehaviour = null;
c = await callWorker({ method: 'GET', path: '/batch/sync', env: fEnvOk });
const fQOk = c.json && c.json.questions && c.json.questions[0];
check('ok skeptic with no breaks + verified solver → solutionConfirmed is true', !!fQOk && !!fQOk.perQuestion && fQOk.perQuestion.solutionConfirmed === true, JSON.stringify(fQOk && fQOk.perQuestion && fQOk.perQuestion.solutionConfirmed));

// 20d. The report timeout resets on resume: a batch paused by the
// cap (or by an admin) and resumed after the 60-minute window
// still completes with a report instead of 'error'.
// (d1) Manual pause + resume.
const fKvR = mockKv();
const fEnvR = { MSK_GUARD_KV: fKvR, GEMINI_API_KEY: 'env-key-123' };
const fTickR = () => worker.scheduled({ cron: '* * * * *' }, fEnvR, {});
fetchBehaviour = (url, init) => fixModelResponse(init);
c = await callWorker({ method: 'POST', path: '/batch/create', body: { questions: [batchQs[0]], selection: { rule: 'all-eligible' } }, env: fEnvR });
for (let i = 0; i < 5; i++) { t = await fTickR(); }
let fRecR = await fixBatchRecord(fKvR);
check('resume batch reached the report phase', !!fRecR && fRecR.pos.qi >= 1 && fRecR.reportStatus === 'pending', JSON.stringify(fRecR && { pos: fRecR.pos, reportStatus: fRecR.reportStatus }));
fRecR.reportStartedAt = Date.now() - 61 * 60 * 1000;
await fKvR.put('batch:' + fRecR.id, JSON.stringify(fRecR));
c = await callWorker({ method: 'POST', path: '/batch/pause', body: {}, env: fEnvR });
check('batch pauses', c.status === 200 && c.json && c.json.status === 'paused', 'status=' + c.status);
c = await callWorker({ method: 'POST', path: '/batch/resume', body: {}, env: fEnvR });
check('batch resumes', c.status === 200 && c.json && c.json.status === 'active', 'status=' + c.status);
fRecR = await fixBatchRecord(fKvR);
check('resume resets the report clock', !!fRecR && fRecR.reportStartedAt === null, JSON.stringify(fRecR && fRecR.reportStartedAt));
for (let i = 0; i < 3; i++) { t = await fTickR(); }
fetchBehaviour = null;
fRecR = await fixBatchRecord(fKvR);
check('paused-then-resumed batch completes with a report (no timeout error)', !!fRecR && fRecR.reportStatus === 'done' && fRecR.status === 'finished', JSON.stringify(fRecR && { reportStatus: fRecR.reportStatus, status: fRecR.status }));
// (d2) Auto-resume after a cap pause the next day.
const fKvA2 = mockKv();
const fEnvA2 = { MSK_GUARD_KV: fKvA2, GEMINI_API_KEY: 'env-key-123' };
const fTickA2 = () => worker.scheduled({ cron: '* * * * *' }, fEnvA2, {});
fetchBehaviour = (url, init) => fixModelResponse(init);
c = await callWorker({ method: 'POST', path: '/batch/create', body: { questions: [batchQs[0]], selection: { rule: 'all-eligible' } }, env: fEnvA2 });
for (let i = 0; i < 5; i++) { t = await fTickA2(); }
let fRecA2 = await fixBatchRecord(fKvA2);
fRecA2.status = 'paused-cap';
fRecA2.stoppedDay = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
fRecA2.reportStartedAt = Date.now() - 61 * 60 * 1000;
await fKvA2.put('batch:' + fRecA2.id, JSON.stringify(fRecA2));
for (let i = 0; i < 3; i++) { t = await fTickA2(); }
fetchBehaviour = null;
fRecA2 = await fixBatchRecord(fKvA2);
check('cap-paused batch auto-resumed next day completes with a report (no timeout error)', !!fRecA2 && fRecA2.reportStatus === 'done' && fRecA2.status === 'finished', JSON.stringify(fRecA2 && { reportStatus: fRecA2.reportStatus, status: fRecA2.status }));

// 20e. Staging at finish: a 45-question batch has all 45 entries
// staged the moment the last question finishes — before the
// report phase reads anything — and the report then completes in
// one tick.
const fKv45s = mockKv();
await fKv45s.put('guard:cap:gemini', '1000');
const fEnv45s = { MSK_GUARD_KV: fKv45s, GEMINI_API_KEY: 'env-key-123' };
const fTick45s = () => worker.scheduled({ cron: '* * * * *' }, fEnv45s, {});
const fQs45s = [];
for (let i = 1; i <= 45; i++) fQs45s.push({ qid: 'FUP-45-' + String(i).padStart(3, '0'), question: 'FUP-45-' + String(i).padStart(3, '0') + '\nWhich muscle initiates shoulder abduction?\nA) Supraspinatus\nB) Deltoid', originalFile: 'Upper limb test.pdf', sourceType: 'mock', curriculumExcerpt: 'Supraspinatus initiates abduction from 0 to 18 degrees.', curriculumCitation: 'Upper limb تجميعات.pdf p3', curriculumVersion: '2026-12-03' });
fetchBehaviour = (url, init) => fixModelResponse(init);
c = await callWorker({ method: 'POST', path: '/batch/create', body: { questions: fQs45s, selection: { rule: 'all-eligible' } }, env: fEnv45s });
check('45-question staging batch created', c.status === 200 && c.json && c.json.ok === true && c.json.questions === 45, 'status=' + c.status);
let fRec45s = null;
let fStagedAtFinish = null;
for (let i = 0; i < 400; i++) {
  t = await fTick45s();
  fRec45s = await fixBatchRecord(fKv45s);
  if (fRec45s && fRec45s.pos.qi >= 45) { fStagedAtFinish = { entries: Array.isArray(fRec45s.reportEntries) ? fRec45s.reportEntries.length : -1, offset: fRec45s.reportReadOffset }; break; }
}
check('all 45 summaries are staged the moment the last question finishes (before any report read)', !!fStagedAtFinish && fStagedAtFinish.entries === 45 && fStagedAtFinish.offset === 0, JSON.stringify(fStagedAtFinish));
let fTicksAfter = 0;
for (let i = 0; i < 5 && fRec45s && fRec45s.status !== 'finished'; i++) { t = await fTick45s(); fTicksAfter++; fRec45s = await fixBatchRecord(fKv45s); }
check('staged batch finishes with a report in one extra tick', !!fRec45s && fRec45s.status === 'finished' && fRec45s.reportStatus === 'done' && fTicksAfter === 1, JSON.stringify(fRec45s && { status: fRec45s.status, reportStatus: fRec45s.reportStatus, ticksAfter: fTicksAfter }));
check('staged batch report entries are exactly 45 (no duplicates)', !!fRec45s && Array.isArray(fRec45s.reportEntries) && fRec45s.reportEntries.length === 45, JSON.stringify(fRec45s && fRec45s.reportEntries && fRec45s.reportEntries.length));
fetchBehaviour = null;

// 20f. Gap-fill: a batch whose staged entries were lost (old batch
// shape) still completes — the report phase reads the missing
// questions back.
const fKvG = mockKv();
const fEnvG = { MSK_GUARD_KV: fKvG, GEMINI_API_KEY: 'env-key-123' };
const fTickG = () => worker.scheduled({ cron: '* * * * *' }, fEnvG, {});
fetchBehaviour = (url, init) => fixModelResponse(init);
c = await callWorker({ method: 'POST', path: '/batch/create', body: { questions: [batchQs[0], batchQs[1]], selection: { rule: 'all-eligible' } }, env: fEnvG });
for (let i = 0; i < 10; i++) { t = await fTickG(); }
let fRecG = await fixBatchRecord(fKvG);
check('gap-fill batch reached the report phase with both entries staged', !!fRecG && fRecG.pos.qi >= 2 && Array.isArray(fRecG.reportEntries) && fRecG.reportEntries.length === 2, JSON.stringify(fRecG && { pos: fRecG.pos, entries: fRecG.reportEntries && fRecG.reportEntries.length }));
// Simulate a lost staged entry (an old batch, or a rec put that
// failed after the question put): drop one entry.
fRecG.reportEntries = fRecG.reportEntries.slice(0, 1);
await fKvG.put('batch:' + fRecG.id, JSON.stringify(fRecG));
for (let i = 0; i < 3; i++) { t = await fTickG(); }
fetchBehaviour = null;
fRecG = await fixBatchRecord(fKvG);
check('gap-fill re-reads the missing question and the report completes with both entries', !!fRecG && fRecG.reportStatus === 'done' && Array.isArray(fRecG.reportEntries) && fRecG.reportEntries.length === 2, JSON.stringify(fRecG && { reportStatus: fRecG.reportStatus, entries: fRecG.reportEntries && fRecG.reportEntries.length }));

// 20g. Pagination: /batch/status and /batch/sync page at 40 —
// above 48 questions a single call used to blow the 50-subrequest
// limit, so sync from the site failed.
const fKvP = mockKv();
await fKvP.put('guard:cap:gemini', '1000');
const fEnvP = { MSK_GUARD_KV: fKvP, GEMINI_API_KEY: 'env-key-123' };
const fQsP = [];
for (let i = 1; i <= 45; i++) fQsP.push({ qid: 'FUP-PG-' + String(i).padStart(3, '0'), question: 'FUP-PG-' + String(i).padStart(3, '0') + '\nWhich muscle initiates shoulder abduction?\nA) Supraspinatus\nB) Deltoid', originalFile: 'Upper limb test.pdf', sourceType: 'mock', curriculumExcerpt: 'Supraspinatus initiates abduction from 0 to 18 degrees.', curriculumCitation: 'Upper limb تجميعات.pdf p3', curriculumVersion: '2026-12-03' });
c = await callWorker({ method: 'POST', path: '/batch/create', body: { questions: fQsP, selection: { rule: 'all-eligible' } }, env: fEnvP });
check('45-question pagination batch created', c.status === 200 && c.json && c.json.ok === true && c.json.questions === 45, 'status=' + c.status);
c = await callWorker({ method: 'GET', path: '/batch/status', env: fEnvP });
check('/batch/status returns the first page (40) with total + hasMore', c.status === 200 && c.json && c.json.questions.length === 40 && c.json.total === 45 && c.json.hasMore === true && c.json.offset === 0 && c.json.limit === 40, 'status=' + c.status + ' ' + JSON.stringify(c.json && { n: c.json.questions && c.json.questions.length, total: c.json.total, hasMore: c.json.hasMore }));
c = await callWorker({ method: 'GET', path: '/batch/status?offset=40', env: fEnvP });
check('/batch/status second page returns the remaining 5 with hasMore false', c.status === 200 && c.json && c.json.questions.length === 5 && c.json.total === 45 && c.json.hasMore === false && c.json.offset === 40, JSON.stringify(c.json && { n: c.json.questions && c.json.questions.length, hasMore: c.json.hasMore }));
c = await callWorker({ method: 'GET', path: '/batch/status?offset=999', env: fEnvP });
check('/batch/status past the end returns an empty page with hasMore false', c.status === 200 && c.json && c.json.questions.length === 0 && c.json.hasMore === false, JSON.stringify(c.json && { n: c.json.questions && c.json.questions.length, hasMore: c.json.hasMore }));
c = await callWorker({ method: 'GET', path: '/batch/status?limit=500', env: fEnvP });
check('/batch/status clamps limit to 40', c.status === 200 && c.json && c.json.questions.length === 40 && c.json.limit === 40, JSON.stringify(c.json && { n: c.json.questions && c.json.questions.length, limit: c.json.limit }));
c = await callWorker({ method: 'GET', path: '/batch/sync', env: fEnvP });
check('/batch/sync returns the first page (40) with total + hasMore', c.status === 200 && c.json && c.json.questions.length === 40 && c.json.total === 45 && c.json.hasMore === true, JSON.stringify(c.json && { n: c.json.questions && c.json.questions.length, total: c.json.total, hasMore: c.json.hasMore }));
c = await callWorker({ method: 'GET', path: '/batch/sync?offset=40&limit=40', env: fEnvP });
check('/batch/sync second page returns the remaining 5 with hasMore false', c.status === 200 && c.json && c.json.questions.length === 5 && c.json.hasMore === false, JSON.stringify(c.json && { n: c.json.questions && c.json.questions.length, hasMore: c.json.hasMore }));

// (c) The measurement-only override is gone: a body.groqModel is
// ignored on the classifier too (the solver case is covered in
// section 17) — the split routing wins.
fetchBehaviour = (url) => String(url).indexOf('api.groq.com') !== -1 ? openAiOk() : geminiOk();
seenBodies.length = 0;
r = await runAgent('classifier', { ip: '127.0.0.17', env: { GROQ_API_KEY: 'groq-key-1' }, body: { provider: 'groq', groqModel: 'openai/gpt-oss-20b', input: { question: 'Q?' } } });
check('body.groqModel is ignored for the classifier (split routing wins)', r.status === 200 && r.json.model === 'qwen/qwen3.8-27b', 'status=' + r.status + ' model=' + r.json.model);
check('ignored groqModel never reaches groq on the classifier either', groqModelsSent().join(',') === 'qwen/qwen3.8-27b', groqModelsSent().join(','));
fetchBehaviour = null;

// 21. Multi-key rotation (PR #53, extended to 20 slots 2026-12-05):
//     Groq GROQ_API_KEY/_2.../_20 and Gemini GEMINI_API_KEY/_2.../_20
//     rotate round-robin, fail over to the next key
//     on 429 or a per-model cap, and are guarded PER KEY (Groq 1,000
//     req/day/model/key, Gemini 20/day/key). The Groq token cap is
//     PER MODEL 200,000/day per model per key (TPD is per model per
//     organization, Groq docs — per-model TPD unverified live; the
//     request caps AND the token cap multiply per model and per key).
//     A key that is not configured is skipped, never breaks
//     a run; the same key value in two slots counts once; slot 0 keeps
//     the legacy guard keys so counts carry over a deploy. Traces and
//     batch decisions carry only the slot number (keySlot), never a
//     key value.
const rotIp = '127.0.0.21';
const seenBearer = [];
function groqOkCapture(url, init) {
  if (init && init.headers && init.headers.authorization) seenBearer.push(init.headers.authorization);
  if (String(url).indexOf('api.groq.com') !== -1) return openAiOk();
  return geminiOk();
}

// (a) Round-robin across three Groq keys, wrapping to slot 0.
let rotKv = mockKv();
fetchBehaviour = groqOkCapture;
seenBearer.length = 0;
const rotSlots = [];
for (let i = 0; i < 4; i++) {
  r = await runAgent('classifier', { ip: rotIp, env: { GROQ_API_KEY: 'groq-key-1', GROQ_API_KEY_2: 'groq-key-2', GROQ_API_KEY_3: 'groq-key-3', MSK_GUARD_KV: rotKv }, body: { provider: 'groq', input: { question: 'Q?' } } });
  rotSlots.push(r.json && r.json.keySlot);
}
check('groq round-robin uses slots 0,1,2,0 in order', JSON.stringify(rotSlots) === '[0,1,2,0]', JSON.stringify(rotSlots));
check('groq round-robin sends each physical key in turn', seenBearer.join(',') === 'Bearer groq-key-1,Bearer groq-key-2,Bearer groq-key-3,Bearer groq-key-1', seenBearer.join(','));
check('groq round-robin counts per key bucket (slot 0 twice, others once)', (await rotKv.get('guard:count:groq:qwen:' + today)) === '2' && (await rotKv.get('guard:count:groq:key2:qwen:' + today)) === '1' && (await rotKv.get('guard:count:groq:key3:qwen:' + today)) === '1', 'slot0=' + await rotKv.get('guard:count:groq:qwen:' + today) + ' key2=' + await rotKv.get('guard:count:groq:key2:qwen:' + today) + ' key3=' + await rotKv.get('guard:count:groq:key3:qwen:' + today));

// (b) A single key still uses slot 0 and the legacy bucket only.
rotKv = mockKv();
seenBearer.length = 0;
r = await runAgent('classifier', { ip: rotIp, env: { GROQ_API_KEY: 'groq-key-1', MSK_GUARD_KV: rotKv }, body: { provider: 'groq', input: { question: 'Q?' } } });
check('single groq key uses slot 0 with the legacy guard bucket', r.status === 200 && r.json.keySlot === 0 && (await rotKv.get('guard:count:groq:qwen:' + today)) === '1' && (await rotKv.get('guard:count:groq:key2:qwen:' + today)) === null, 'keySlot=' + r.json.keySlot + ' count=' + await rotKv.get('guard:count:groq:qwen:' + today));
fetchBehaviour = null;

// (c) Failover on 429: key 1 answers 429, key 2 answers 200 in the
//     same request; both attempts are counted and traced.
rotKv = mockKv();
fetchBehaviour = (url, init) => {
  if (String(url).indexOf('api.groq.com') !== -1) {
    const auth = (init && init.headers && init.headers.authorization) || '';
    seenBearer.push(auth);
    if (auth === 'Bearer groq-key-1') return openAi429();
    return openAiOk();
  }
  return geminiOk();
};
seenBearer.length = 0;
r = await runAgent('classifier', { ip: rotIp, env: { GROQ_API_KEY: 'groq-key-1', GROQ_API_KEY_2: 'groq-key-2', GROQ_API_KEY_3: 'groq-key-3', MSK_GUARD_KV: rotKv }, body: { provider: 'groq', input: { question: 'Q?' } } });
check('groq 429 on key 1 fails over to key 2 in the same request', r.status === 200 && r.json.keySlot === 1, 'status=' + r.status + ' keySlot=' + r.json.keySlot);
check('groq failover counts both attempts (one per key)', (await rotKv.get('guard:count:groq:qwen:' + today)) === '1' && (await rotKv.get('guard:count:groq:key2:qwen:' + today)) === '1', 'slot0=' + await rotKv.get('guard:count:groq:qwen:' + today) + ' key2=' + await rotKv.get('guard:count:groq:key2:qwen:' + today));
check('groq failover trace records the failed slot-0 attempt and the slot-1 success', Array.isArray(r.json.attempts) && r.json.attempts.some((a) => a.keySlot === 0 && a.error) && r.json.attempts.some((a) => a.keySlot === 1 && a.ok), JSON.stringify(r.json.attempts));
fetchBehaviour = null;

// (d) Failover on a per-key cap: key 1 capped does not block key 2,
//     and all three capped still returns 429 without a provider call.
rotKv = mockKv();
await rotKv.put('guard:count:groq:qwen:' + today, '1000');
fetchBehaviour = groqOkCapture;
seenBearer.length = 0;
r = await runAgent('classifier', { ip: rotIp, env: { GROQ_API_KEY: 'groq-key-1', GROQ_API_KEY_2: 'groq-key-2', GROQ_API_KEY_3: 'groq-key-3', MSK_GUARD_KV: rotKv }, body: { provider: 'groq', input: { question: 'Q?' } } });
check('capped groq key 1 is skipped (rotation starts at slot 1: 1000 % 3 = 1)', r.status === 200 && r.json.keySlot === 1 && seenBearer[0] === 'Bearer groq-key-2', 'keySlot=' + r.json.keySlot + ' bearer=' + seenBearer.join(','));
rotKv = mockKv();
await rotKv.put('guard:count:groq:120b:' + today, '1000');
await rotKv.put('guard:count:groq:key2:120b:' + today, '1000');
await rotKv.put('guard:count:groq:key3:120b:' + today, '1000');
seenUrls.length = 0;
r = await runSolver({ ip: rotIp, env: { GROQ_API_KEY: 'groq-key-1', GROQ_API_KEY_2: 'groq-key-2', GROQ_API_KEY_3: 'groq-key-3', MSK_GUARD_KV: rotKv }, body: { provider: 'groq', input: { question: 'Q?' } } });
check('all three groq keys capped on 120b returns 429 DAILY_CAP_REACHED without a provider call', r.status === 429 && r.json.error === 'DAILY_CAP_REACHED' && seenUrls.every((u) => u.indexOf('api.groq.com') === -1), 'status=' + r.status + ' urls=' + seenUrls.join('|'));
fetchBehaviour = null;

// (e) An unconfigured middle key is skipped; the same key value in
//     two slots counts once.
rotKv = mockKv();
fetchBehaviour = groqOkCapture;
seenBearer.length = 0;
const skipSlots = [];
for (let i = 0; i < 2; i++) {
  r = await runAgent('classifier', { ip: rotIp, env: { GROQ_API_KEY: 'groq-key-1', GROQ_API_KEY_3: 'groq-key-3', MSK_GUARD_KV: rotKv }, body: { provider: 'groq', input: { question: 'Q?' } } });
  skipSlots.push(r.json && r.json.keySlot);
}
check('missing GROQ_API_KEY_2 is skipped (slots 0 then 2)', JSON.stringify(skipSlots) === '[0,2]', JSON.stringify(skipSlots) + ' bearer=' + seenBearer.join(','));
check('missing key leaves no guard bucket behind', (await rotKv.get('guard:count:groq:key2:qwen:' + today)) === null, 'key2=' + await rotKv.get('guard:count:groq:key2:qwen:' + today));
rotKv = mockKv();
seenBearer.length = 0;
for (let i = 0; i < 2; i++) {
  r = await runAgent('classifier', { ip: rotIp, env: { GROQ_API_KEY: 'same-key', GROQ_API_KEY_2: 'same-key', GROQ_API_KEY_3: 'groq-key-3', MSK_GUARD_KV: rotKv }, body: { provider: 'groq', input: { question: 'Q?' } } });
}
check('same key value in two slots counts once (only slots 0 and 2 are used)', seenBearer.join(',') === 'Bearer same-key,Bearer groq-key-3' && (await rotKv.get('guard:count:groq:qwen:' + today)) === '1' && (await rotKv.get('guard:count:groq:key2:qwen:' + today)) === null && (await rotKv.get('guard:count:groq:key3:qwen:' + today)) === '1', 'bearer=' + seenBearer.join(','));
fetchBehaviour = null;

// (f) The per-key Groq token cap blocks only the capped key: the
//     other keys keep working in the same request.
rotKv = mockKv();
await rotKv.put('guard:tokens:groq:120b:' + today, '200000');
fetchBehaviour = groqOkCapture;
seenUrls.length = 0;
r = await runSolver({ ip: rotIp, env: { GROQ_API_KEY: 'groq-key-1', GROQ_API_KEY_2: 'groq-key-2', GROQ_API_KEY_3: 'groq-key-3', MSK_GUARD_KV: rotKv }, body: { provider: 'groq', input: { question: 'Q?' } } });
check('per-model token cap blocks only the capped model/key (slot 1 answers)', r.status === 200 && r.json.keySlot === 1, 'status=' + r.status + ' keySlot=' + (r.json && r.json.keySlot));
check('per-model token cap failover records tokens against the answering key only', (await rotKv.get('guard:tokens:groq:key2:120b:' + today)) === '180' && (await rotKv.get('guard:tokens:groq:120b:' + today)) === '200000', 'key2 120b=' + await rotKv.get('guard:tokens:groq:key2:120b:' + today));

// (f2) Every key at its own token cap blocks the whole chain.
rotKv = mockKv();
await rotKv.put('guard:tokens:groq:120b:' + today, '200000');
await rotKv.put('guard:tokens:groq:key2:120b:' + today, '200000');
await rotKv.put('guard:tokens:groq:key3:120b:' + today, '200000');
seenUrls.length = 0;
r = await runSolver({ ip: rotIp, env: { GROQ_API_KEY: 'groq-key-1', GROQ_API_KEY_2: 'groq-key-2', GROQ_API_KEY_3: 'groq-key-3', MSK_GUARD_KV: rotKv }, body: { provider: 'groq', input: { question: 'Q?' } } });
check('all keys at their 120b token cap block the chain (429, no groq call)', r.status === 429 && r.json.error === 'DAILY_CAP_REACHED' && seenUrls.every((u) => u.indexOf('api.groq.com') === -1), 'status=' + r.status + ' urls=' + seenUrls.join('|'));
fetchBehaviour = null;

// (g) /guard/cap with a key param scopes the override to one slot;
//     invalid key numbers are rejected.
rotKv = mockKv();
g = await callWorker({ method: 'POST', path: '/guard/cap', body: { provider: 'groq', model: 'qwen', key: 2, cap: 1 }, env: { MSK_GUARD_KV: rotKv } });
check('POST /guard/cap with key 2 sets the slot-2 override only', g.status === 200 && g.json.ok === true && g.json.key === 2 && g.json.perKey === true && g.json.cap === 1, 'status=' + g.status + ' ' + JSON.stringify(g.json));
g = await callWorker({ method: 'POST', path: '/guard/cap', body: { provider: 'groq', model: 'qwen', key: 20, cap: 1 }, env: { MSK_GUARD_KV: rotKv } });
check('POST /guard/cap with key 20 sets the slot-20 override', g.status === 200 && g.json.ok === true && g.json.key === 20 && g.json.perKey === true && g.json.cap === 1, 'status=' + g.status + ' ' + JSON.stringify(g.json));
g = await callWorker({ method: 'POST', path: '/guard/cap', body: { provider: 'groq', key: 21, cap: 5 }, env: { MSK_GUARD_KV: rotKv } });
check('POST /guard/cap with key 21 returns 400 INVALID_KEY', g.status === 400 && g.json.error === 'INVALID_KEY', 'status=' + g.status + ' ' + JSON.stringify(g.json));
g = await callWorker({ method: 'POST', path: '/guard/cap', body: { provider: 'openrouter', key: 2, cap: 5 }, env: { MSK_GUARD_KV: rotKv } });
check('POST /guard/cap with key 2 for single-key openrouter returns 400 INVALID_KEY', g.status === 400 && g.json.error === 'INVALID_KEY', 'status=' + g.status + ' ' + JSON.stringify(g.json));
g = await callWorker({ method: 'POST', path: '/guard/cap', body: { provider: 'gemini', key: 2, cap: 5 }, env: { MSK_GUARD_KV: rotKv } });
check('POST /guard/cap with key 2 for gemini sets the slot-2 override', g.status === 200 && g.json.ok === true && g.json.key === 2 && g.json.cap === 5, 'status=' + g.status + ' ' + JSON.stringify(g.json));
await rotKv.put('guard:count:groq:key2:qwen:' + today, '1');
fetchBehaviour = groqOkCapture;
seenBearer.length = 0;
r = await runAgent('classifier', { ip: rotIp, env: { GROQ_API_KEY: 'groq-key-1', GROQ_API_KEY_2: 'groq-key-2', GROQ_API_KEY_3: 'groq-key-3', MSK_GUARD_KV: rotKv }, body: { provider: 'groq', input: { question: 'Q?' } } });
check('per-key cap override is enforced (key 2 at 1 of 1 fails over to key 3)', r.status === 200 && r.json.keySlot === 2 && seenBearer[0] === 'Bearer groq-key-3', 'keySlot=' + r.json.keySlot + ' bearer=' + seenBearer.join(','));
check('per-key cap override trace records the capped slot-1 attempt', Array.isArray(r.json.attempts) && r.json.attempts.some((a) => a.keySlot === 1 && a.error === 'DAILY_CAP_REACHED'), JSON.stringify(r.json.attempts));
fetchBehaviour = null;

// (h) /guard/status reports per-key breakdowns and summed totals;
//     GET / and GET /agents report the configured key counts.
rotKv = mockKv();
fetchBehaviour = groqOkCapture;
for (let i = 0; i < 3; i++) {
  r = await runAgent('classifier', { ip: rotIp, env: { GROQ_API_KEY: 'groq-key-1', GROQ_API_KEY_2: 'groq-key-2', GROQ_API_KEY_3: 'groq-key-3', MSK_GUARD_KV: rotKv }, body: { provider: 'groq', input: { question: 'Q?' } } });
}
fetchBehaviour = null;
const rotEnv = { MSK_GUARD_KV: rotKv, GROQ_API_KEY: 'groq-key-1', GROQ_API_KEY_2: 'groq-key-2', GROQ_API_KEY_3: 'groq-key-3', GEMINI_API_KEY: 'gem-key-1', GEMINI_API_KEY_2: 'gem-key-2', GEMINI_API_KEY_3: 'gem-key-3' };
g = await callWorker({ method: 'GET', path: '/guard/status', env: rotEnv });
const rotQwen = g.json && g.json.providers && g.json.providers.groq && g.json.providers.groq.models && g.json.providers.groq.models.qwen;
check('guard status qwen model totals sum across keys (3 used, cap 3000)', g.json.providers.groq.cap === 9000 && g.json.providers.groq.todayCount === 3 && rotQwen.todayCount === 3 && rotQwen.cap === 3000, JSON.stringify(g.json.providers.groq).slice(0, 400));
check('guard status qwen model has a per-key breakdown (1, 1, 1)', Array.isArray(rotQwen.keys) && rotQwen.keys.length === 3 && rotQwen.keys[0].slot === 0 && rotQwen.keys[0].todayCount === 1 && rotQwen.keys[1].slot === 1 && rotQwen.keys[1].todayCount === 1 && rotQwen.keys[2].slot === 2 && rotQwen.keys[2].todayCount === 1 && rotQwen.keys.every((k) => k.cap === 1000), JSON.stringify(rotQwen.keys));
const rotGem = g.json.providers.gemini;
check('guard status gemini totals sum across keys (cap 60, 3 keys)', rotGem.cap === 60 && rotGem.todayCount === 0 && Array.isArray(rotGem.keys) && rotGem.keys.length === 3 && rotGem.keys.every((k) => k.cap === 20), JSON.stringify(rotGem));
g = await callWorker({ method: 'GET', path: '/', env: rotEnv });
check('GET / reports rotation key counts and per-key caps', g.status === 200 && g.json.rotation && g.json.rotation.groqKeys === 3 && g.json.rotation.geminiKeys === 3 && g.json.rotation.perKeyRequestCap.groqPerModel === 1000 && g.json.rotation.perKeyRequestCap.gemini === 20, JSON.stringify(g.json.rotation));
c = await callWorker({ method: 'GET', path: '/agents', env: rotEnv });
const rotGroqEntry = c.json && c.json.providers && c.json.providers.find((p) => p.id === 'groq');
const rotGemEntry = c.json && c.json.providers && c.json.providers.find((p) => p.id === 'gemini');
check('GET /agents reports groq keys 3 + per-key cap and gemini keys 3 + per-key cap', !!rotGroqEntry && rotGroqEntry.keys === 3 && rotGroqEntry.perKeyDailyCap === 1000 && !!rotGemEntry && rotGemEntry.keys === 3 && rotGemEntry.perKeyDailyCap === 20, JSON.stringify([rotGroqEntry, rotGemEntry]));

// (i) Gemini round-robin, 429 failover, and cap failover.
rotKv = mockKv();
fetchBehaviour = null;
seenKeys.length = 0;
const gemSlots = [];
for (let i = 0; i < 4; i++) {
  r = await runSolver({ ip: rotIp, env: { GEMINI_API_KEY: 'gem-key-1', GEMINI_API_KEY_2: 'gem-key-2', GEMINI_API_KEY_3: 'gem-key-3', MSK_GUARD_KV: rotKv }, body: { input: { question: 'Q?' } } });
  gemSlots.push(r.json && r.json.keySlot);
}
check('gemini round-robin uses slots 0,1,2,0 in order', JSON.stringify(gemSlots) === '[0,1,2,0]', JSON.stringify(gemSlots));
check('gemini round-robin sends each physical key in turn', seenKeys.join(',') === 'gem-key-1,gem-key-2,gem-key-3,gem-key-1', seenKeys.join(','));
check('gemini round-robin counts per key bucket (slot 0 twice, others once)', (await rotKv.get('guard:count:gemini:' + today)) === '2' && (await rotKv.get('guard:count:gemini:key2:' + today)) === '1' && (await rotKv.get('guard:count:gemini:key3:' + today)) === '1', 'slot0=' + await rotKv.get('guard:count:gemini:' + today) + ' key2=' + await rotKv.get('guard:count:gemini:key2:' + today) + ' key3=' + await rotKv.get('guard:count:gemini:key3:' + today));
rotKv = mockKv();
fetchBehaviour = (url) => {
  const k = new URL(String(url)).searchParams.get('key');
  if (String(url).indexOf('generativelanguage.googleapis.com') !== -1 && k === 'gem-key-1') return gemini429();
  return geminiOk();
};
seenKeys.length = 0;
r = await runSolver({ ip: rotIp, env: { GEMINI_API_KEY: 'gem-key-1', GEMINI_API_KEY_2: 'gem-key-2', GEMINI_API_KEY_3: 'gem-key-3', MSK_GUARD_KV: rotKv }, body: { input: { question: 'Q?' } } });
check('gemini 429 on key 1 fails over to key 2 in the same request', r.status === 200 && r.json.keySlot === 1, 'status=' + r.status + ' keySlot=' + r.json.keySlot);
check('gemini failover trace records the failed slot-0 attempt', Array.isArray(r.json.attempts) && r.json.attempts.some((a) => a.keySlot === 0 && a.error), JSON.stringify(r.json.attempts));
fetchBehaviour = null;
rotKv = mockKv();
await rotKv.put('guard:count:gemini:' + today, '20');
seenKeys.length = 0;
r = await runSolver({ ip: rotIp, env: { GEMINI_API_KEY: 'gem-key-1', GEMINI_API_KEY_2: 'gem-key-2', GEMINI_API_KEY_3: 'gem-key-3', MSK_GUARD_KV: rotKv }, body: { input: { question: 'Q?' } } });
check('capped gemini key 1 is skipped (rotation starts at slot 2)', r.status === 200 && r.json.keySlot === 2 && seenKeys[0] === 'gem-key-3', 'keySlot=' + r.json.keySlot + ' keys=' + seenKeys.join(','));
rotKv = mockKv();
await rotKv.put('guard:count:gemini:' + today, '20');
await rotKv.put('guard:count:gemini:key2:' + today, '20');
await rotKv.put('guard:count:gemini:key3:' + today, '20');
seenUrls.length = 0;
r = await runSolver({ ip: rotIp, env: { GEMINI_API_KEY: 'gem-key-1', GEMINI_API_KEY_2: 'gem-key-2', GEMINI_API_KEY_3: 'gem-key-3', MSK_GUARD_KV: rotKv }, body: { input: { question: 'Q?' } } });
check('all three gemini keys capped returns 429 DAILY_CAP_REACHED without a provider call', r.status === 429 && r.json.error === 'DAILY_CAP_REACHED' && seenUrls.every((u) => u.indexOf('generativelanguage.googleapis.com') === -1), 'status=' + r.status + ' urls=' + seenUrls.join('|'));

// (j) Caller-supplied Gemini key keeps its slot: it is used first,
//     the env slot-0 secret is skipped for that call, and a caller
//     key equal to an env secret is not double-counted.
rotKv = mockKv();
seenKeys.length = 0;
const callerSlots = [];
for (let i = 0; i < 2; i++) {
  r = await runSolver({ ip: rotIp, env: { GEMINI_API_KEY: 'env-key-1', GEMINI_API_KEY_2: 'env-key-2', MSK_GUARD_KV: rotKv }, body: { apiKey: 'body-key-9', input: { question: 'Q?' } } });
  callerSlots.push(r.json && r.json.keySlot);
}
check('caller gemini key is used first, then the env _2 key (env slot-0 skipped)', JSON.stringify(callerSlots) === '[0,1]' && seenKeys.join(',') === 'body-key-9,env-key-2', JSON.stringify(callerSlots) + ' keys=' + seenKeys.join(','));
check('caller key counts in the slot-0 bucket, env _2 in its own', (await rotKv.get('guard:count:gemini:' + today)) === '1' && (await rotKv.get('guard:count:gemini:key2:' + today)) === '1', 'slot0=' + await rotKv.get('guard:count:gemini:' + today) + ' key2=' + await rotKv.get('guard:count:gemini:key2:' + today));
rotKv = mockKv();
seenKeys.length = 0;
for (let i = 0; i < 2; i++) {
  r = await runSolver({ ip: rotIp, env: { GEMINI_API_KEY: 'env-key-1', GEMINI_API_KEY_2: 'env-key-2', MSK_GUARD_KV: rotKv }, body: { apiKey: 'env-key-1', input: { question: 'Q?' } } });
}
check('caller key equal to the env secret is not double-counted', seenKeys.join(',') === 'env-key-1,env-key-2' && (await rotKv.get('guard:count:gemini:' + today)) === '1' && (await rotKv.get('guard:count:gemini:key2:' + today)) === '1', 'keys=' + seenKeys.join(','));

// (k) Cross-check: both legs carry their keySlot in the trace.
//     Fresh IP: section 21 already spent rotIp's 30 /run calls
//     per minute, and this scenario must not trip the limiter.
const rotIpX = '127.0.0.23';
fetchBehaviour = (url) => String(url).indexOf('api.groq.com') !== -1 ? openAiOk() : geminiOk();
seenKeys.length = 0;
r = await runSolver({ ip: rotIpX, env: { GEMINI_API_KEY: 'gem-key-1', GEMINI_API_KEY_2: 'gem-key-2', GEMINI_API_KEY_3: 'gem-key-3', GROQ_API_KEY: 'groq-key-1', MSK_GUARD_KV: mockKv() }, body: { crosscheck: true, crosscheckProviders: ['gemini', 'groq'], input: { question: 'Q?' } } });
check('crosscheck gemini leg + groq leg both carry keySlot 0', r.status === 200 && r.json.crosscheck && Array.isArray(r.json.crosscheck.runs) && r.json.crosscheck.runs.length === 2 && r.json.crosscheck.runs[0].keySlot === 0 && r.json.crosscheck.runs[1].keySlot === 0, 'status=' + r.status + ' ' + JSON.stringify(r.json.crosscheck && r.json.crosscheck.runs));
fetchBehaviour = null;

// (l) Batch tick with three Groq keys: decisions record keySlot,
//     and the batch still finishes with its report.
const rotBatchKv = mockKv();
const rotBatchEnv = { MSK_GUARD_KV: rotBatchKv, GROQ_API_KEY: 'groq-key-1', GROQ_API_KEY_2: 'groq-key-2', GROQ_API_KEY_3: 'groq-key-3' };
const rotBatchTick = () => worker.scheduled({ cron: '* * * * *' }, rotBatchEnv, {});
fetchBehaviour = (url, init) => {
  const body = (init && init.body) ? String(init.body) : '';
  // The reporter runs on the batch provider (groq here), so it needs
  // an OpenAI-shaped answer on groq URLs, not the Gemini shape the
  // older batch stubs returned (that shape parses to '' on groq and
  // the reporter fails 3 times — the batch still finishes, but with
  // reportStatus 'error' and no report record).
  if (body.indexOf('You are the Reporter') !== -1) return String(url).indexOf('api.groq.com') !== -1 ? openAiText('{"perQuestion":[],"report":"# تقرير الدفعة\\n\\nخلصت.","confidence":100}') : geminiText('{"perQuestion":[],"report":"# تقرير الدفعة\\n\\nخلصت.","confidence":100}');
  if (String(url).indexOf('api.groq.com') !== -1) return openAiOk();
  return geminiOk();
};
c = await callWorker({ method: 'POST', path: '/batch/create', body: { questions: [
  { qid: 'BATCH-ROT-1', question: 'BATCH-ROT-1\nWhich muscle initiates shoulder abduction?\nA) Supraspinatus\nB) Deltoid', originalFile: 'Upper limb test.pdf', sourceType: 'mock', curriculumExcerpt: 'Supraspinatus initiates abduction from 0 to 18 degrees.', curriculumCitation: 'Upper limb تجميعات.pdf p3', curriculumVersion: '2026-12-03' }
], selection: { rule: 'all-eligible' }, provider: 'groq' }, env: rotBatchEnv });
check('rotation batch create with provider groq succeeds', c.status === 200 && c.json && c.json.ok === true, 'status=' + c.status + ' ' + JSON.stringify(c.json));
let rotDone = false;
for (let i = 0; i < 15 && !rotDone; i++) {
  t = await rotBatchTick();
  const st = await callWorker({ method: 'GET', path: '/batch/status', env: rotBatchEnv });
  rotDone = !!(st.json && st.json.batch && st.json.batch.status === 'finished');
}
c = await callWorker({ method: 'GET', path: '/batch/sync', env: rotBatchEnv });
const rotQ1 = c.json && c.json.questions && c.json.questions.find((q) => q.qid === 'BATCH-ROT-1');
const rotClassifier = rotQ1 && rotQ1.decisions && rotQ1.decisions.find((x) => x.agent === 'classifier');
const rotBatchStatus = await callWorker({ method: 'GET', path: '/batch/status', env: rotBatchEnv });
check('rotation batch finished with its report', rotDone === true, String(rotDone));
check('rotation batch classifier decision records keySlot 0', !!rotClassifier && rotClassifier.keySlot === 0, JSON.stringify(rotClassifier));
check('rotation batch model-calling decisions record a numeric keySlot (general-reviewer calls no model, so null)', !!rotQ1 && rotQ1.decisions.length === 5 && rotQ1.decisions.filter((d) => d.agent !== 'general-reviewer').every((d) => typeof d.keySlot === 'number' && d.keySlot >= 0 && d.keySlot <= 2) && rotQ1.decisions.find((d) => d.agent === 'general-reviewer').keySlot === null, JSON.stringify(rotQ1 && rotQ1.decisions.map((d) => [d.agent, d.keySlot])));
check('rotation batch report record carries the reporter keySlot', !!rotBatchStatus.json && !!rotBatchStatus.json.batch && !!rotBatchStatus.json.batch.report && typeof rotBatchStatus.json.batch.report.keySlot === 'number', JSON.stringify(rotBatchStatus.json && rotBatchStatus.json.batch && rotBatchStatus.json.batch.report));
fetchBehaviour = null;

// (m) 20-slot extension: slot 19 (_20) is reachable — rotation starts
//     there when the totals point at it — and GET / reports 4 keys
//     when 4 are configured (the live state: _2/_3/_4 added).
//     Fresh IP: section 21 already spent ~29 of rotIp's 30 /run
//     calls per minute, and this scenario must not trip the limiter.
const rotIp20 = '127.0.0.22';
rotKv = mockKv();
const env20 = { MSK_GUARD_KV: rotKv };
for (let i = 1; i <= 20; i++) env20[i === 1 ? 'GROQ_API_KEY' : 'GROQ_API_KEY_' + i] = 'groq-key-' + i;
// 19 calls already made against slot 0, so the next start is
// 19 % 20 = 19 — the _20 key.
await rotKv.put('guard:count:groq:qwen:' + today, '19');
fetchBehaviour = groqOkCapture;
seenBearer.length = 0;
r = await runAgent('classifier', { ip: rotIp20, env: env20, body: { provider: 'groq', input: { question: 'Q?' } } });
check('rotation with 20 keys reaches slot 19 (_20) when totals point there', r.status === 200 && r.json.keySlot === 19 && seenBearer[0] === 'Bearer groq-key-20', 'keySlot=' + r.json.keySlot + ' bearer=' + seenBearer.join(','));
check('slot-19 call counts in its own guard bucket', (await rotKv.get('guard:count:groq:key20:qwen:' + today)) === '1', 'key20=' + await rotKv.get('guard:count:groq:key20:qwen:' + today));
fetchBehaviour = null;
// GET / with 4 keys per provider reports 4 (capacity 20, count 4).
const env4 = { MSK_GUARD_KV: mockKv(), GROQ_API_KEY: 'groq-key-1', GROQ_API_KEY_2: 'groq-key-2', GROQ_API_KEY_3: 'groq-key-3', GROQ_API_KEY_4: 'groq-key-4', GEMINI_API_KEY: 'gem-key-1', GEMINI_API_KEY_2: 'gem-key-2', GEMINI_API_KEY_3: 'gem-key-3', GEMINI_API_KEY_4: 'gem-key-4' };
g = await callWorker({ method: 'GET', path: '/', env: env4 });
check('GET / reports rotation key counts 4 and 4 with four keys configured', g.status === 200 && g.json.rotation && g.json.rotation.groqKeys === 4 && g.json.rotation.geminiKeys === 4, JSON.stringify(g.json.rotation));
g = await callWorker({ method: 'GET', path: '/guard/status', env: env4 });
check('guard status shows a 2,400,000 total token cap with four keys (200,000 x 3 models x 4 keys)', g.status === 200 && g.json.providers.groq.tokenCap === 2400000 && g.json.providers.groq.models && g.json.providers.groq.models['120b'].keys && g.json.providers.groq.models['120b'].keys.length === 4 && g.json.providers.groq.models['120b'].keys.every((k) => k.tokenCap === 200000), JSON.stringify(g.json.providers.groq).slice(0, 300));

globalThis.fetch = realFetch;
console.log('TOTAL: worker key-resolution checks, ' + fails + ' failed');
process.exit(fails ? 1 : 0);
