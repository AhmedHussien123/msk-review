/**
 * msk-review agent-company worker (Cloudflare Worker).
 *
 * What it does: coordinates the agent company (see docs/agents.md and
 * agents/agents.json). A caller (the site, or a human running a batch)
 * POSTs work to /run/:agent with the model API key of the person who
 * runs the batch. The worker calls the model, enforces the confidence
 * rule, and returns the decision. It never stores an API key, never
 * approves or deletes a question, and never writes to the bank itself —
 * the caller records the decision in the /audit node and updates the
 * question's pipeline.stage.
 *
 * Multi-provider (Phase 2): the worker can call three providers —
 * Gemini (native), Groq and OpenRouter (one shared OpenAI-compatible
 * path). Routing: `body.provider` forces one provider, `body.providers`
 * gives an order, otherwise the default order is Gemini → Groq →
 * OpenRouter, failing over to the next provider on 429 / quota / auth
 * / 5xx. Every /run response reports the provider and model actually
 * used (trace fields). Groq and OpenRouter keys come from the Worker
 * secrets env.GROQ_API_KEY / env.OPENROUTER_API_KEY only — the site
 * never holds them, and no key is ever logged or returned.
 *
 * Cross-check: POST /run/:agent with `crosscheck: true` runs the same
 * agent on two providers (default Gemini + Groq) and returns both
 * decisions plus an explicit `agree` flag. AGREEMENT IS AGREEMENT
 * ONLY — it is never correctness, and the response says so in
 * `crosscheck.agreementNote`. Ground truth is the human-written
 * answer sources. Nothing in this file presents agreement as proof
 * of correctness.
 *
 * Cost guard (Phase 2, enforced in the Worker, not the UI): per-source
 * stop + daily request cap, both stored in Cloudflare KV bound as
 * env.MSK_GUARD_KV (namespace "msk-review-guard"). A stopped provider
 * is never called, even with a valid token; a provider over its daily
 * cap is not called either. The guard FAILS CLOSED: if the KV binding
 * is missing, every provider call is refused with 503
 * GUARD_STORE_UNAVAILABLE — the worker never falls back to an
 * in-memory guard, because an isolate-local guard is bypassable and
 * resets. The only remaining user step is attaching the binding
 * (see worker/README.md). GET / and GET /agents stay public;
 * /audit spends nothing.
 *
 * What is NOT live yet (blocked, needs a human with the accounts):
 * - `wrangler deploy` on a Cloudflare account (see worker/README.md).
 * - API keys, supplied per batch by the person running it or as
 *   Worker secrets (env — set with `wrangler secret put` by a human
 *   with the account; see worker/README.md). Without a key for a
 *   provider, that provider is skipped; with no key anywhere every
 *   /run call answers 503 NO_API_KEY — by design, no key is invented
 *   or stored in this repo. Secrets are only reachable because fetch
 *   takes the env argument.
 *
 * CORS: the site calls this worker from the browser (origin
 * https://ahmedhussien123.github.io), so the worker answers OPTIONS
 * preflight and adds Access-Control-Allow-Origin for that origin only
 * (never `*`) to every response, including errors — otherwise the
 * browser rejects the call and the site cannot even read a 503
 * NO_API_KEY. Any other origin gets no allow header.
 *
 * Deployed (2026-12-04): https://msk-review-agents.jbdh2164.workers.dev/
 * — imported from this repo into Cloudflare, but auto-deploy follows
 * the clone repo Abdo217869/msk-review-agents, NOT this repo. A push
 * here does not redeploy the live worker; redeploy from this repo with
 * `wrangler deploy`, or sync / re-point the Cloudflare connection.
 * Phase 5 shipped the first 3 agents (extractor, classifier,
 * source-reviewer). Phase 6 added the rest: solver, skeptic and reporter
 * call the model; general-reviewer prepares the brief for Muse (it IS
 * Muse, so it never calls another model from the worker).
 */

// Registry copy: the source of truth is agents/agents.json. Keep the
// stage/job/threshold fields in sync when the registry changes.
const AGENTS = [
  { id: 'extractor', stage: 1, job: 'Reads a PDF and outputs raw questions only — stem + options as written. No solving, no classifying, no editing.', permissions: 'read-only', confidenceThreshold: 70, enabled: true },
  { id: 'classifier', stage: 2, job: "Checks UL vs LL and which of Dr Omar's 15 UL chapters a question belongs to; corrects the chapter or flags it for a human.", permissions: 'suggest', confidenceThreshold: 70, enabled: true },
  { id: 'source-reviewer', stage: 3, job: 'Records the source type and chapter, links duplicates to a master question, and flags suspicious cases: old curriculum, garbled wording, missing option.', permissions: 'suggest', confidenceThreshold: 70, enabled: true },
  { id: 'solver', stage: 4, job: 'Solves unanswered questions, compares against the curriculum, and verifies existing answers. Recommends approval, never approves finally.', permissions: 'recommend-approve', confidenceThreshold: 75, enabled: true },
  { id: 'skeptic', stage: 5, job: 'Challenge stage after the Solver and before the General Reviewer: tries to break the question — two correct answers? Ambiguous wording? An illogical option?', permissions: 'suggest', confidenceThreshold: 70, enabled: true },
  { id: 'general-reviewer', stage: 6, job: "Muse / زعتر. Reviews all prior agents' work, sends a question back to the stage that erred, and gives the final recommendation to the team / Dr Omar.", permissions: 'recommend-approve', confidenceThreshold: 80, enabled: true },
  { id: 'reporter', stage: 7, job: 'Writes the per-batch report: how many came in / were accepted / rejected and why, duplicates, suspicious cases, who did what.', permissions: 'read-only', confidenceThreshold: 0, enabled: true }
];

const PIPELINE_STAGES = ['extracted', 'classified', 'source-checked', 'solved', 'skeptic-checked', 'review', 'reported', 'done'];
const CONFIDENCE_DEFAULT = 70;

// CORS: only the review site may call this worker from a browser.
// The site origin is https://ahmedhussien123.github.io — never `*`.
// Any other origin gets no Access-Control-Allow-Origin header, so the
// browser blocks the call by design.
const SITE_ORIGIN = 'https://ahmedhussien123.github.io';

function corsHeaders(request) {
  var origin = '';
  try { origin = (request && request.headers) ? (request.headers.get('origin') || '') : ''; } catch (e) { origin = ''; }
  if (origin !== SITE_ORIGIN) return {};
  return {
    'Access-Control-Allow-Origin': SITE_ORIGIN,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, x-gemini-key, x-worker-token',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin'
  };
}

function withCors(res, request) {
  var headers = new Headers(res.headers);
  var extra = corsHeaders(request);
  Object.keys(extra).forEach(function (k) { headers.set(k, extra[k]); });
  return new Response(res.body, { status: res.status, headers: headers });
}

function json(body, status, extraHeaders) {
  var headers = { 'content-type': 'application/json' };
  if (extraHeaders) Object.keys(extraHeaders).forEach(function (k) { headers[k] = extraHeaders[k]; });
  return new Response(JSON.stringify(body), { status: status || 200, headers: headers });
}

function findAgent(id) {
  return AGENTS.find(function (a) { return a.id === id; }) || null;
}

/**
 * Confidence rule (applies to every agent): a decision whose confidence
 * is below the agent's threshold does not continue down the pipeline —
 * it goes to a human immediately, with the reason recorded.
 */
function applyConfidenceRule(agent, decision) {
  var threshold = typeof agent.confidenceThreshold === 'number' ? agent.confidenceThreshold : CONFIDENCE_DEFAULT;
  var conf = typeof decision.confidence === 'number' ? decision.confidence : 0;
  if (conf < threshold) {
    return { agent: agent.id, stage: agent.stage, decision: 'human', reason: 'Confidence ' + conf + '% is below the ' + threshold + '% threshold — routed to a human.', confidence: conf, result: decision.result || null };
  }
  return { agent: agent.id, stage: agent.stage, decision: decision.decision || 'ok', reason: decision.reason || '', confidence: conf, result: decision.result || null };
}

/**
 * Emergency stop: the site owns the per-agent enabled flags
 * (Firebase /agentFlags, toggled by the admin). The caller sends the
 * disabled agent ids in the request body; a stopped agent never runs —
 * its work is routed to a human instead. The worker itself keeps no
 * mutable flag store in this skeleton.
 */
function agentStopped(agent, body) {
  if (agent.enabled === false) return true;
  var disabled = (body && Array.isArray(body.disabledAgents)) ? body.disabledAgents : [];
  return disabled.indexOf(agent.id) !== -1;
}

/**
 * Gemini model (verified 2026-12-04 against Google's own models page,
 * ai.google.dev/gemini-api/docs/models): the old id gemini-2.0-flash was
 * shut down by Google on 2026-06-01 — every call to it returns 404
 * "is not found for API version v1beta". gemini-2.5-flash is deprecated
 * too; the page routes it to gemini-3.5-flash-lite. The page lists as
 * Stable: gemini-3.8-flash, gemini-3.6-flash, gemini-3.5-flash-lite and
 * gemini-3.1-flash-lite — there is NO plain gemini-3.5-flash endpoint.
 * The proof: on 2026-12-04 our own calls to gemini-3.5-flash came back
 * with a quota error naming model gemini-3.6-flash
 * (GenerateRequestsPerDayPerProjectPerModel-FreeTier, 20/day) — the
 * API routes 3.5-flash requests to 3.6-flash. So the primary here is
 * gemini-3.6-flash, the Stable model Google actually serves and bills
 * under; the fallback stays gemini-3.5-flash-lite, which has its own
 * separate 20/day free quota. The REST path stays v1beta
 * generateContent.
 */
const GEMINI_MODEL = 'gemini-3.6-flash';
const GEMINI_FALLBACK_MODEL = 'gemini-3.5-flash-lite';
const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models/';

async function callGeminiWithModel(apiKey, prompt, model) {
  var res = await fetch(GEMINI_API_BASE + model + ':generateContent?key=' + encodeURIComponent(apiKey), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] })
  });
  var bodyText = '';
  try { bodyText = await res.text(); } catch (e) { bodyText = ''; }
  if (!res.ok) {
    // Full error body, not just the status: Gemini's body names the
    // problem (e.g. "models/gemini-2.0-flash is not found for API
    // version v1beta"), which is the final proof of a retired model id.
    throw new Error('Gemini request failed with HTTP ' + res.status + ' for model ' + model + ': ' + bodyText.slice(0, 2000));
  }
  var data;
  try { data = JSON.parse(bodyText); } catch (e) {
    throw new Error('Gemini returned non-JSON for model ' + model + ': ' + bodyText.slice(0, 500));
  }
  var text = (((data.candidates || [])[0] || {}).content || {}).parts || [];
  // Token counts only, never the key: usageMetadata carries counts,
  // and the run log records counts, never credentials.
  var um = data.usageMetadata || null;
  var usage = null;
  if (um && typeof um.promptTokenCount === 'number' && typeof um.candidatesTokenCount === 'number' && typeof um.totalTokenCount === 'number') {
    // total is Gemini's own number and may exceed prompt + completion:
    // thinking models count internal thoughts tokens in the total (and
    // bill them), so record thoughts and cached separately, never folded
    // into prompt or completion.
    usage = { prompt: um.promptTokenCount, completion: um.candidatesTokenCount, total: um.totalTokenCount, thoughts: typeof um.thoughtsTokenCount === 'number' ? um.thoughtsTokenCount : null, cached: typeof um.cachedContentTokenCount === 'number' ? um.cachedContentTokenCount : null };
  }
  return { text: text.map(function (p) { return p.text || ''; }).join(''), model: model, usage: usage };
}

async function callGemini(apiKey, prompt) {
  try {
    return await callGeminiWithModel(apiKey, prompt, GEMINI_MODEL);
  } catch (err) {
    var msg = String((err && err.message) || '');
    // Retry once with the fallback on 404 (retired/renamed id) AND on
    // 429 (daily quota exhausted): the fallback has its own separate
    // 20/day free quota, so a 429 on the primary does not mean the
    // fallback is exhausted too. Any other error is not retried.
    if (msg.indexOf('HTTP 404') === -1 && msg.indexOf('HTTP 429') === -1) throw err;
    try {
      return await callGeminiWithModel(apiKey, prompt, GEMINI_FALLBACK_MODEL);
    } catch (fallbackErr) {
      throw new Error(msg + ' | fallback ' + GEMINI_FALLBACK_MODEL + ' also failed: ' + String((fallbackErr && fallbackErr.message) || fallbackErr));
    }
  }
}

/**
 * OpenAI-compatible path (Phase 2): one call shape covers Groq and
 * OpenRouter, both of which speak POST /chat/completions with
 * {model, messages:[{role:'user',content}], temperature}. Temperature
 * is 0 — agents classify and solve, they do not write creatively.
 *
 * Groq (verified 2026-12-04, console.groq.com/docs/rate-limits):
 * model openai/gpt-oss-120b, free tier 30 RPM / 1,000 RPD / 8,000 TPM /
 * 200,000 TPD, limits per organization. Key: env.GROQ_API_KEY only.
 *
 * OpenRouter (verified 2026-12-04,
 * openrouter.ai/docs/api_reference/limits): :free models, 20 RPM /
 * 50 RPD without credits, 1,000 RPD after >= $10 credits. The free
 * list rotates weekly, so the model is NOT hard-coded: it is read
 * from GET /api/v1/models (preferred general chat models first, else
 * the first free model), or taken from body.openrouterModel, with the
 * documented default below if the list cannot be read. Key:
 * env.OPENROUTER_API_KEY only.
 */
const GROQ_API_BASE = 'https://api.groq.com/openai/v1';
const GROQ_MODEL = 'openai/gpt-oss-120b';
const OPENROUTER_API_BASE = 'https://openrouter.ai/api/v1';
const OPENROUTER_MODELS_URL = 'https://openrouter.ai/api/v1/models';
const OPENROUTER_DEFAULT_MODEL = 'google/gemma-4-31b-it:free'; // verified free on 2026-12-04; the live list is read first
const OPENROUTER_PREFERRED_FREE = ['google/gemma-4-31b-it:free', 'google/gemma-4-26b-a4b-it:free', 'nvidia/nemotron-3.5-lightning:free'];
const OPENROUTER_MODEL_CACHE_TTL_MS = 300000; // 5 minutes, per isolate
var openRouterModelCache = { model: null, at: 0 };

async function callOpenAICompatible(baseUrl, apiKey, model, prompt, providerName) {
  var res = await fetch(baseUrl + '/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'authorization': 'Bearer ' + apiKey },
    body: JSON.stringify({ model: model, messages: [{ role: 'user', content: prompt }], temperature: 0 })
  });
  var bodyText = '';
  try { bodyText = await res.text(); } catch (e) { bodyText = ''; }
  if (!res.ok) {
    throw new Error(providerName + ' request failed with HTTP ' + res.status + ' for model ' + model + ': ' + bodyText.slice(0, 2000));
  }
  var data;
  try { data = JSON.parse(bodyText); } catch (e) {
    throw new Error(providerName + ' returned non-JSON for model ' + model + ': ' + bodyText.slice(0, 500));
  }
  var text = (((data.choices || [])[0] || {}).message || {}).content || '';
  var u = data.usage || null;
  var usage = null;
  if (u && typeof u.prompt_tokens === 'number' && typeof u.completion_tokens === 'number' && typeof u.total_tokens === 'number') {
    usage = { prompt: u.prompt_tokens, completion: u.completion_tokens, total: u.total_tokens, thoughts: null, cached: null };
  }
  return { text: String(text), model: model, usage: usage };
}

async function fetchOpenRouterFreeModel() {
  var now = Date.now();
  if (openRouterModelCache.model && now - openRouterModelCache.at < OPENROUTER_MODEL_CACHE_TTL_MS) return openRouterModelCache.model;
  var chosen = OPENROUTER_DEFAULT_MODEL;
  try {
    var res = await fetch(OPENROUTER_MODELS_URL, { method: 'GET', headers: { 'content-type': 'application/json' } });
    if (res.ok) {
      var data = await res.json();
      var free = ((data && data.data) || []).filter(function (m) {
        return m && typeof m.id === 'string' && m.id.slice(-5) === ':free' && m.pricing && (m.pricing.prompt === '0' || m.pricing.prompt === 0);
      }).map(function (m) { return m.id; });
      var pick = null;
      for (var i = 0; i < OPENROUTER_PREFERRED_FREE.length; i++) {
        if (free.indexOf(OPENROUTER_PREFERRED_FREE[i]) !== -1) { pick = OPENROUTER_PREFERRED_FREE[i]; break; }
      }
      if (!pick && free.length) pick = free[0];
      if (pick) chosen = pick;
    }
  } catch (e) { chosen = OPENROUTER_DEFAULT_MODEL; }
  openRouterModelCache = { model: chosen, at: now };
  return chosen;
}

function parseModelJson(text) {
  var m = String(text || '').match(/\{[\s\S]*\}/);
  if (!m) throw new Error('Model did not return JSON');
  return JSON.parse(m[0]);
}

const PROMPTS = {
  extractor: function (input) {
    return 'You extract raw exam questions from the text below. Output ONLY a JSON object {"questions":[{"stem":"...","options":{"A":"...","B":"...","C":"...","D":"...","E":""}}],"confidence":0-100}. ' +
      'Rules: copy the stem and options exactly as written; never solve, never classify, never edit wording, never invent an answer or an option. ' +
      'If a block has no options, skip it. Text:\n' + (input.text || '');
  },
  classifier: function (input) {
    return 'You check the classification of this anatomy question. Output ONLY a JSON object {"limb":"UL or LL","chapter":"one of: Bones, Pectoral Ms, Back Ms, Scapular Ms, Serratus & Arm Ms, Flexors of FA, Extensors of FA, Hand Ms, Joints, Arteries, Veins, Lymphatics, Nerves & Dermatomes, Specials, Surface anatomy & clinical & N injuries","needsHuman":false,"confidence":0-100,"reason":"..."}. ' +
      'Set needsHuman true when the chapter is genuinely ambiguous. Question:\n' + (input.question || '');
  },
  solver: function (input) {
    return 'You solve this anatomy question and verify the answer against the curriculum excerpt if given. Output ONLY a JSON object {"answer":"A","reason":"...","curriculumRef":"...","confidence":0-100}. ' +
      'If the curriculum excerpt does not support the answer, say so in reason and lower confidence. Never invent a curriculum reference. Question + options + excerpt:\n' + JSON.stringify(input || {});
  },
  skeptic: function (input) {
    return 'You try to break this anatomy question. Output ONLY a JSON object {"verdict":"break or no-break","breaks":[{"type":"two-correct-answers|ambiguous-wording|illogical-option|other","proof":"..."}],"confidence":0-100}. ' +
      'Be adversarial but fair: only report real breaks with proof. Question, options, proposed answer:\n' + JSON.stringify(input || {});
  },
  reporter: function (input) {
    return 'You write a per-batch report in Arabic (markdown). Input is a JSON summary of a batch: counts in/accepted/rejected with reasons, duplicates, suspicious cases, who did what. Output ONLY a JSON object {"report":"...markdown...","confidence":100}. Batch:\n' + JSON.stringify(input || {});
  },
  'source-reviewer': function (input) {
    return 'You review the source and duplicates of this anatomy question. Output ONLY a JSON object {"sourceType":"final/end/mock/self-effort/library/course/unknown","duplicateOf":"qid or empty","flags":["old-curriculum?","garbled-wording?","missing-option?"],"confidence":0-100,"reason":"..."}. ' +
      'Flag old-curriculum only when the text or source clearly indicates the old curriculum; never guess. ' +
      'duplicateOf is the qid of the master question when this question asks the same thing, else empty. Question:\n' + JSON.stringify(input.question || input);
  }
};

/**
 * Key resolution. Gemini: request body apiKey, the x-gemini-key
 * header, then the GEMINI_API_KEY Worker secret (env). Groq and
 * OpenRouter: the Worker secrets env.GROQ_API_KEY /
 * env.OPENROUTER_API_KEY only — the site never holds these keys, so
 * there is no body/header override for them. A stored secret is only
 * reachable because fetch takes the env argument.
 */
function resolveApiKey(body, request, env) {
  if (body && body.apiKey) return body.apiKey;
  var headerKey = (request && request.headers) ? request.headers.get('x-gemini-key') : '';
  if (headerKey) return headerKey;
  if (env && env.GEMINI_API_KEY) return env.GEMINI_API_KEY;
  return '';
}

function resolveProviderKeys(body, request, env) {
  return {
    gemini: resolveApiKey(body, request, env),
    groq: (env && env.GROQ_API_KEY) || '',
    openrouter: (env && env.OPENROUTER_API_KEY) || ''
  };
}

/**
 * Run-token auth + rate limit (2026-12-04): CORS only stops browsers —
 * anyone who knows the URL can POST /run/... with curl and burn the
 * team's Gemini key (verified live: a request with no key and no Origin
 * still reached Gemini through the env secret). So /run requires a
 * shared secret: env WORKER_TOKEN (or WORKER_TOKEN_2 — either passes;
 * the second is the agent's own token, for testing /run without
 * sharing the team's token), sent as the x-worker-token header.
 * Fail closed — if the secret is not set, /run answers 503
 * WORKER_TOKEN_NOT_SET instead of running unauthenticated. On top of
 * the token, each IP gets 30 /run calls per minute (sliding window,
 * in-memory per isolate — best-effort, not a global cap); over that,
 * 429 RATE_LIMITED with Retry-After: 60. GET / and /agents stay public
 * (no key spend there); /audit spends nothing either.
 *
 * Honest limit: the site sends this token from the browser, so anyone
 * who opens the site can read it from the page — the token stops
 * blind drive-by abuse, it is not a lock. The rate limit caps what a
 * leaked token can burn. Real per-reviewer auth is a later step.
 */
const WORKER_TOKEN_HEADER = 'x-worker-token';
const RATE_LIMIT_PER_MINUTE = 30;
const RATE_LIMIT_WINDOW_MS = 60000;
const rateBuckets = new Map(); // ip -> array of request timestamps

function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  if (a.length !== b.length) return false;
  var diff = 0;
  for (var i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// Either run token passes: the team's WORKER_TOKEN, or WORKER_TOKEN_2
// (the agent's own token, so it can test /run without sharing the
// team's token). The first token keeps working unchanged.
function checkRunAuth(request, env) {
  var tokens = [env && env.WORKER_TOKEN, env && env.WORKER_TOKEN_2].filter(function (t) { return !!t; });
  if (tokens.length === 0) return { ok: false, status: 503, error: 'WORKER_TOKEN_NOT_SET', detail: 'No WORKER_TOKEN secret is set on this Worker — set it in Cloudflare (Workers > msk-review-agents > Settings > Variables and Secrets). /run stays closed until then.' };
  var given = (request && request.headers) ? (request.headers.get(WORKER_TOKEN_HEADER) || '') : '';
  if (!tokens.some(function (t) { return timingSafeEqual(given, t); })) return { ok: false, status: 401, error: 'UNAUTHORIZED', detail: 'Missing or wrong x-worker-token header. The run token is shared privately with the team, never committed to the repo.' };
  return { ok: true };
}

function clientIp(request) {
  var h = (request && request.headers) || null;
  if (!h) return 'unknown';
  var cf = h.get('cf-connecting-ip') || '';
  if (cf) return cf.trim();
  var xff = h.get('x-forwarded-for') || '';
  if (xff) return (xff.split(',')[0] || '').trim() || 'unknown';
  return 'unknown';
}

function checkRateLimit(request) {
  var ip = clientIp(request);
  var now = Date.now();
  var hits = (rateBuckets.get(ip) || []).filter(function (t) { return now - t < RATE_LIMIT_WINDOW_MS; });
  if (hits.length >= RATE_LIMIT_PER_MINUTE) {
    rateBuckets.set(ip, hits);
    return { ok: false, status: 429, error: 'RATE_LIMITED', detail: 'Too many /run calls from this IP — 30 per minute. Wait a minute and retry.' };
  }
  hits.push(now);
  rateBuckets.set(ip, hits);
  if (rateBuckets.size > 5000) rateBuckets.delete(rateBuckets.keys().next().value);
  return { ok: true };
}

/**
 * Cost guard (Phase 2) — enforced in the Worker, never UI-only.
 *
 * State lives in Cloudflare KV bound as env.MSK_GUARD_KV (namespace
 * "msk-review-guard"). Keys, all plain strings, never keys/tokens:
 * - guard:stopped:<provider> = '1' when that source is stopped.
 * - guard:count:<provider>:<YYYY-MM-DD> = requests attempted that UTC
 *   day (incremented before the provider call, so a failed call still
 *   counts — it still hit the provider).
 * - guard:cap:<provider> = optional per-provider daily cap override
 *   (integer as text); absent means the default below.
 *
 * Defaults are the free-tier daily request caps (verified 2026-12-04):
 * Gemini 20/day, Groq 1,000/day, OpenRouter 50/day. All three
 * providers are free tier, so the cap is a REQUEST cap (spend is $0);
 * it exists to stop a leaked token burning a whole day's allowance
 * in one run. Counts are best-effort: KV has no atomic increment, so
 * two calls in the same instant can both read N and both write N+1.
 * The cap is a guardrail, not an exact billing meter.
 *
 * FAIL CLOSED: if the KV binding is missing, every provider call is
 * refused with 503 GUARD_STORE_UNAVAILABLE. There is deliberately no
 * in-memory fallback — an isolate-local guard resets on eviction and
 * is bypassable, so it would be a false sense of protection.
 */
const GUARD_KV_BINDING = 'MSK_GUARD_KV';
const PROVIDERS = ['gemini', 'groq', 'openrouter'];
const DAILY_CAPS = { gemini: 20, groq: 1000, openrouter: 50 };

function utcDay() {
  return new Date().toISOString().slice(0, 10);
}

function guardKv(env) {
  return (env && env[GUARD_KV_BINDING]) || null;
}

function guardCountKey(provider, day) {
  return 'guard:count:' + provider + ':' + day;
}

// Check one provider before calling it. Returns {ok:true, count, cap,
// countKey} when the call may proceed, else {ok:false, status, error,
// detail}. Never throws on a missing store — it reports it.
async function guardCheck(provider, env) {
  var kv = guardKv(env);
  if (!kv) {
    return { ok: false, status: 503, error: 'GUARD_STORE_UNAVAILABLE', detail: 'The cost guard has no store: the KV binding ' + GUARD_KV_BINDING + ' is not attached to this Worker. Attach the "msk-review-guard" namespace in Cloudflare (Workers > msk-review-agents > Settings > Bindings) and redeploy. Provider calls stay blocked until then.' };
  }
  var stopped = await kv.get('guard:stopped:' + provider);
  if (stopped === '1') {
    return { ok: false, status: 423, error: 'PROVIDER_STOPPED', detail: 'Provider ' + provider + ' is stopped by the admin (cost guard). It is never called until an admin starts it again with POST /guard/start.' };
  }
  var day = utcDay();
  var countKey = guardCountKey(provider, day);
  var raw = await kv.get(countKey);
  var count = parseInt(raw || '0', 10);
  if (isNaN(count) || count < 0) count = 0;
  var capRaw = await kv.get('guard:cap:' + provider);
  var cap = DAILY_CAPS[provider];
  if (capRaw !== null && capRaw !== undefined && capRaw !== '') {
    var parsed = parseInt(capRaw, 10);
    if (!isNaN(parsed) && parsed >= 0) cap = parsed;
  }
  if (count >= cap) {
    return { ok: false, status: 429, error: 'DAILY_CAP_REACHED', detail: 'Provider ' + provider + ' reached its daily cap of ' + cap + ' requests (' + count + ' used today, UTC day ' + day + '). It is not called again until tomorrow, or until an admin raises the cap with POST /guard/cap.' };
  }
  return { ok: true, count: count, cap: cap, countKey: countKey };
}

// Record one attempted call against the daily cap. Called after a
// successful guardCheck, before the provider call.
async function guardCount(provider, env, check) {
  var kv = guardKv(env);
  await kv.put(check.countKey, String(check.count + 1));
}

async function guardStatus(env) {
  var kv = guardKv(env);
  if (!kv) return null;
  var day = utcDay();
  var providers = {};
  for (var i = 0; i < PROVIDERS.length; i++) {
    var p = PROVIDERS[i];
    var stopped = await kv.get('guard:stopped:' + p);
    var raw = await kv.get(guardCountKey(p, day));
    var count = parseInt(raw || '0', 10);
    if (isNaN(count) || count < 0) count = 0;
    var capRaw = await kv.get('guard:cap:' + p);
    var cap = DAILY_CAPS[p];
    if (capRaw !== null && capRaw !== undefined && capRaw !== '') {
      var parsed = parseInt(capRaw, 10);
      if (!isNaN(parsed) && parsed >= 0) cap = parsed;
    }
    providers[p] = { stopped: stopped === '1', todayCount: count, cap: cap };
  }
  return { kv: true, day: day, providers: providers };
}

/**
 * Provider routing. `body.provider` forces one provider ('gemini',
 * 'groq', 'openrouter'); `body.providers` gives an explicit order;
 * otherwise the default order is Gemini → Groq → OpenRouter. A forced
 * provider is tried alone; the default order fails over to the next
 * provider on any failure (429 / quota / auth / 5xx / network).
 */
function resolveProviderOrder(body) {
  if (body && typeof body.provider === 'string' && PROVIDERS.indexOf(body.provider) !== -1) return [body.provider];
  if (body && Array.isArray(body.providers) && body.providers.length) {
    var seen = {};
    var order = [];
    body.providers.forEach(function (p) {
      if (PROVIDERS.indexOf(p) !== -1 && !seen[p]) { seen[p] = true; order.push(p); }
    });
    if (order.length) return order;
  }
  return ['gemini', 'groq', 'openrouter'];
}

function isValidProvider(p) {
  return PROVIDERS.indexOf(p) !== -1;
}

async function callProvider(provider, prompt, keys, opts) {
  if (provider === 'gemini') {
    if (!keys.gemini) throw new Error('NO_GEMINI_KEY: no Gemini API key was supplied (body apiKey, x-gemini-key header, or GEMINI_API_KEY secret).');
    var g = await callGemini(keys.gemini, prompt);
    return { text: g.text, provider: 'gemini', model: g.model, usage: g.usage };
  }
  if (provider === 'groq') {
    if (!keys.groq) throw new Error('NO_GROQ_KEY: the GROQ_API_KEY Worker secret is not set.');
    var gr = await callOpenAICompatible(GROQ_API_BASE, keys.groq, GROQ_MODEL, prompt, 'Groq');
    return { text: gr.text, provider: 'groq', model: gr.model, usage: gr.usage };
  }
  if (provider === 'openrouter') {
    if (!keys.openrouter) throw new Error('NO_OPENROUTER_KEY: the OPENROUTER_API_KEY Worker secret is not set.');
    var model = (opts && opts.openrouterModel) || await fetchOpenRouterFreeModel();
    var or = await callOpenAICompatible(OPENROUTER_API_BASE, keys.openrouter, model, prompt, 'OpenRouter');
    return { text: or.text, provider: 'openrouter', model: or.model, usage: or.usage };
  }
  throw new Error('Unknown provider: ' + provider);
}

/**
 * Cross-check agreement. The comparison key is the decision-relevant
 * field of the agent's parsed output — never the free-text reason.
 * reporter output is free text and is not comparable; anything else
 * without a key returns null (agreement not computable).
 *
 * AGREEMENT IS AGREEMENT ONLY. Two models giving the same answer
 * proves they agree, never that the answer is correct. Ground truth
 * is the human-written answer sources. This is stated in every
 * cross-check response (agreementNote) and must be shown wherever
 * the UI displays agreement.
 */
const AGREEMENT_NOTE = 'Agreement between two models is agreement only — it is NOT proof of correctness. Ground truth is the human-written answer sources.';

function agreementKey(agentId, parsed) {
  if (!parsed || typeof parsed !== 'object') return null;
  if (agentId === 'classifier') return [parsed.limb, parsed.chapter];
  if (agentId === 'solver') return [parsed.answer];
  if (agentId === 'source-reviewer') return [parsed.sourceType, parsed.duplicateOf || ''];
  if (agentId === 'skeptic') return [parsed.verdict];
  if (agentId === 'extractor') return [Array.isArray(parsed.questions) ? parsed.questions.length : 0];
  return null;
}

function agreementEqual(agentId, a, b) {
  var ka = agreementKey(agentId, a);
  var kb = agreementKey(agentId, b);
  if (!ka || !kb) return null;
  return JSON.stringify(ka) === JSON.stringify(kb);
}

function makeDecision(agent, parsed) {
  return {
    decision: parsed.needsHuman ? 'human' : 'ok',
    reason: parsed.reason || '',
    confidence: typeof parsed.confidence === 'number' ? parsed.confidence : 0,
    result: parsed
  };
}

async function runCrosscheck(agent, body, env, request, started) {
  var serverMs = function () { return Date.now() - started; };
  var providers = ['gemini', 'groq'];
  if (body && Array.isArray(body.crosscheckProviders) && body.crosscheckProviders.length) {
    var filtered = body.crosscheckProviders.filter(isValidProvider).slice(0, 2);
    if (filtered.length === 2) providers = filtered;
  }
  var keys = resolveProviderKeys(body, request, env);
  var promptFn = PROMPTS[agent.id];
  var runs = [];
  for (var i = 0; i < providers.length; i++) {
    var provider = providers[i];
    var legStarted = Date.now();
    if (!keys[provider]) {
      runs.push({ provider: provider, ok: false, error: 'NO_KEY', detail: 'No API key for provider ' + provider + '.' });
      continue;
    }
    var g = await guardCheck(provider, env);
    if (!g.ok) {
      runs.push({ provider: provider, ok: false, error: g.error, detail: g.detail });
      continue;
    }
    await guardCount(provider, env, g);
    try {
      var call = await callProvider(provider, promptFn(body.input || {}), keys, { openrouterModel: body.openrouterModel });
      var parsed = parseModelJson(call.text);
      var ruled = applyConfidenceRule(agent, makeDecision(agent, parsed));
      runs.push({ provider: provider, model: call.model, ok: true, decision: ruled.decision, confidence: ruled.confidence, reason: ruled.reason, result: ruled.result, serverMs: Date.now() - legStarted, usage: call.usage });
    } catch (err) {
      runs.push({ provider: provider, ok: false, error: 'MODEL_ERROR', detail: String((err && err.message) || err).slice(0, 500) });
    }
  }
  var okRuns = runs.filter(function (r) { return r.ok; });
  var agree = null;
  if (okRuns.length === 2) agree = agreementEqual(agent.id, okRuns[0].result, okRuns[1].result);
  var first = okRuns[0] || null;
  var out;
  if (first) {
    out = { agent: agent.id, stage: agent.stage, decision: first.decision, confidence: first.confidence, reason: first.reason, result: first.result };
  } else {
    out = { agent: agent.id, stage: agent.stage, decision: 'human', confidence: 0, reason: 'Cross-check produced no successful run — routed to a human.', result: null };
  }
  out.provider = 'crosscheck';
  out.model = null;
  out.serverMs = serverMs();
  out.usage = null;
  out.crosscheck = { agree: agree, providers: providers, runs: runs, agreementNote: AGREEMENT_NOTE };
  return json(out);
}

async function runAgent(agent, body, env, request) {
  var started = Date.now();
  var serverMs = function () { return Date.now() - started; };
  if (agentStopped(agent, body)) {
    return json({ agent: agent.id, stage: agent.stage, decision: 'human', reason: 'Agent is stopped (emergency stop) — routed to a human. The rest of the pipeline is unaffected.', confidence: 0, provider: 'gemini', model: null, serverMs: serverMs(), usage: null }, 423);
  }
  // General Reviewer is Muse — the review happens in the Muse loop,
  // not in the worker. The worker prepares the brief (question + all
  // prior agent decisions + the decision-memory reminder) and routes it
  // to Muse; no model call, no API key needed here.
  if (agent.id === 'general-reviewer') {
    var brief = {
      question: (body && body.input && body.input.question) || {},
      priorDecisions: (body && body.input && body.input.decisions) || [],
      decisionMemoryNote: 'Consult agents/decision-memory.json rules before recommending. Final approval is human (team + Dr Omar).'
    };
    return json({ agent: agent.id, stage: agent.stage, decision: 'human', reason: 'General Reviewer is Muse — the review happens in the Muse loop, not in the worker. Brief prepared.', confidence: 100, result: { brief: brief }, provider: 'gemini', model: null, serverMs: serverMs(), usage: null });
  }
  var promptFn = PROMPTS[agent.id];
  if (!promptFn) return json({ error: 'NO_PROMPT', agent: agent.id }, 500);
  if (body && body.crosscheck) return runCrosscheck(agent, body, env, request, started);
  var keys = resolveProviderKeys(body, request, env);
  var order = resolveProviderOrder(body);
  var keyed = order.filter(function (p) { return !!keys[p]; });
  if (!keyed.length) {
    return json({ error: 'NO_API_KEY', agent: agent.id, detail: 'No API key for any of the requested providers (' + order.join(', ') + '). Supply a Gemini key per batch as body apiKey or the x-gemini-key header, or set GEMINI_API_KEY / GROQ_API_KEY / OPENROUTER_API_KEY as Worker secrets — keys are never stored in the repo.' }, 503);
  }
  var attempts = [];
  for (var i = 0; i < keyed.length; i++) {
    var provider = keyed[i];
    var gc = await guardCheck(provider, env);
    if (!gc.ok) {
      attempts.push({ provider: provider, ok: false, error: gc.error, detail: gc.detail });
      continue;
    }
    await guardCount(provider, env, gc);
    try {
      var call = await callProvider(provider, promptFn(body.input || {}), keys, { openrouterModel: body.openrouterModel });
      var parsed = parseModelJson(call.text);
      // Run trace (Phase 1 observability): the response carries the
      // provider, the model actually used (primary or fallback), the
      // server-side time and the token counts, so the site can log the
      // full trace without a second call. Additive only — older callers
      // read the same decision fields as before. `attempts` lists every
      // provider tried before the one that answered.
      var out = applyConfidenceRule(agent, makeDecision(agent, parsed));
      out.provider = call.provider;
      out.model = call.model;
      out.serverMs = serverMs();
      out.usage = call.usage;
      out.attempts = attempts.concat([{ provider: call.provider, ok: true, model: call.model }]);
      return json(out);
    } catch (err) {
      attempts.push({ provider: provider, ok: false, error: 'MODEL_ERROR', detail: String((err && err.message) || err).slice(0, 500) });
    }
  }
  // Every provider failed. If the guard blocked all of them, report
  // the guard error (not a model error) — the fix is admin action,
  // not a retry. Otherwise report all attempts.
  var guardOnly = attempts.length > 0 && attempts.every(function (a) { return a.error === 'PROVIDER_STOPPED' || a.error === 'DAILY_CAP_REACHED' || a.error === 'GUARD_STORE_UNAVAILABLE'; });
  if (guardOnly) {
    var firstGuard = attempts[0];
    var status = firstGuard.error === 'PROVIDER_STOPPED' ? 423 : firstGuard.error === 'DAILY_CAP_REACHED' ? 429 : 503;
    return json({ error: firstGuard.error, agent: agent.id, detail: firstGuard.detail, attempts: attempts }, status);
  }
  return json({ error: 'MODEL_ERROR', agent: agent.id, detail: attempts.map(function (a) { return a.provider + ': ' + (a.detail || a.error); }).join(' | '), attempts: attempts }, 502);
}

function validateAuditEntry(e) {
  var problems = [];
  if (!e || typeof e !== 'object') return ['body must be an object'];
  if (!e.qid) problems.push('qid is required');
  if (!e.agent || !findAgent(e.agent)) problems.push('agent must be a known agent id');
  if (['accept', 'reject', 'return', 'human'].indexOf(e.decision) === -1) problems.push('decision must be accept / reject / return / human');
  if (!e.reason) problems.push('reason is required — every agent decision is recorded with its reason');
  if (typeof e.confidence !== 'number' || e.confidence < 0 || e.confidence > 100) problems.push('confidence must be a number 0-100');
  return problems;
}

export default {
  async fetch(request, env) {
    var url = new URL(request.url);
    var path = url.pathname;

    // CORS preflight from the site: answer it, with the allow headers
    // only for the site origin. Any other origin gets a bare 204 — the
    // browser then blocks the call, by design.
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(request) });
    }
    var res;
    if (request.method === 'GET' && (path === '/' || path === '')) {
      res = json({ service: 'msk-review agent company', version: 1, agents: AGENTS.map(function (a) { return { id: a.id, stage: a.stage, enabled: a.enabled }; }), pipelineStages: PIPELINE_STAGES, providers: PROVIDERS, guard: { store: 'kv', binding: GUARD_KV_BINDING } });
    } else if (request.method === 'GET' && path === '/agents') {
      res = json({ agents: AGENTS, pipelineStages: PIPELINE_STAGES, confidenceDefault: CONFIDENCE_DEFAULT, providers: [{ id: 'gemini', model: GEMINI_MODEL, fallbackModel: GEMINI_FALLBACK_MODEL, dailyCap: DAILY_CAPS.gemini }, { id: 'groq', model: GROQ_MODEL, dailyCap: DAILY_CAPS.groq }, { id: 'openrouter', model: 'read from GET /api/v1/models, default ' + OPENROUTER_DEFAULT_MODEL, dailyCap: DAILY_CAPS.openrouter }], guard: { store: 'kv', binding: GUARD_KV_BINDING } });
    } else if (request.method === 'POST' && path.indexOf('/run/') === 0) {
      var agentId = decodeURIComponent(path.slice('/run/'.length));
      var agent = findAgent(agentId);
      if (!agent) {
        res = json({ error: 'UNKNOWN_AGENT', agent: agentId }, 404);
      } else {
        var body = {};
        try { body = await request.json(); } catch (e) { body = {}; }
        var auth = checkRunAuth(request, env);
        if (!auth.ok) {
          res = json({ error: auth.error, agent: agentId, detail: auth.detail }, auth.status);
        } else {
          var limited = checkRateLimit(request);
          if (!limited.ok) {
            res = json({ error: limited.error, agent: agentId, detail: limited.detail }, limited.status, { 'retry-after': '60' });
          } else {
            res = await runAgent(agent, body, env, request);
          }
        }
      }
    } else if (request.method === 'POST' && path === '/audit') {
      var entry = {};
      try { entry = await request.json(); } catch (e) { entry = {}; }
      var problems = validateAuditEntry(entry);
      if (problems.length) {
        res = json({ error: 'INVALID_AUDIT_ENTRY', problems: problems }, 400);
      } else {
        // The worker is stateless in this skeleton: the caller persists the
        // entry to the Firebase /audit node (the shared audit log shown in
        // the site's Agents view). Returning the normalised entry confirms
        // the shape; a KV/Durable-Object store is a later step if needed.
        res = json({ ok: true, entry: { qid: entry.qid, agent: entry.agent, decision: entry.decision, reason: entry.reason, confidence: entry.confidence, time: entry.time || new Date().toISOString() } });
      }
    } else if (request.method === 'POST' && (path === '/guard/stop' || path === '/guard/start' || path === '/guard/cap')) {
      var gbody = {};
      try { gbody = await request.json(); } catch (e) { gbody = {}; }
      var gauth = checkRunAuth(request, env);
      if (!gauth.ok) {
        res = json({ error: gauth.error, detail: gauth.detail }, gauth.status);
      } else if (!isValidProvider(gbody.provider)) {
        res = json({ error: 'INVALID_PROVIDER', detail: 'provider must be one of: ' + PROVIDERS.join(', ') }, 400);
      } else if (!guardKv(env)) {
        res = json({ error: 'GUARD_STORE_UNAVAILABLE', detail: 'The cost guard has no store: the KV binding ' + GUARD_KV_BINDING + ' is not attached to this Worker. Attach the "msk-review-guard" namespace in Cloudflare (Workers > msk-review-agents > Settings > Bindings) and redeploy.' }, 503);
      } else if (path === '/guard/stop') {
        await guardKv(env).put('guard:stopped:' + gbody.provider, '1');
        res = json({ ok: true, provider: gbody.provider, stopped: true });
      } else if (path === '/guard/start') {
        await guardKv(env).delete('guard:stopped:' + gbody.provider);
        res = json({ ok: true, provider: gbody.provider, stopped: false });
      } else {
        // /guard/cap: body {provider, cap} — cap is an integer >= 0
        // (0 blocks the provider entirely); cap null clears the
        // override back to the default.
        if (gbody.cap === null || gbody.cap === undefined) {
          await guardKv(env).delete('guard:cap:' + gbody.provider);
          res = json({ ok: true, provider: gbody.provider, cap: DAILY_CAPS[gbody.provider], override: false });
        } else if (typeof gbody.cap !== 'number' || Math.floor(gbody.cap) !== gbody.cap || gbody.cap < 0) {
          res = json({ error: 'INVALID_CAP', detail: 'cap must be an integer >= 0, or null to clear the override.' }, 400);
        } else {
          await guardKv(env).put('guard:cap:' + gbody.provider, String(gbody.cap));
          res = json({ ok: true, provider: gbody.provider, cap: gbody.cap, override: true });
        }
      }
    } else if (request.method === 'GET' && path === '/guard/status') {
      var sauth = checkRunAuth(request, env);
      if (!sauth.ok) {
        res = json({ error: sauth.error, detail: sauth.detail }, sauth.status);
      } else {
        var status = await guardStatus(env);
        if (!status) {
          res = json({ error: 'GUARD_STORE_UNAVAILABLE', detail: 'The cost guard has no store: the KV binding ' + GUARD_KV_BINDING + ' is not attached to this Worker.' }, 503);
        } else {
          res = json(status);
        }
      }
    } else {
      res = json({ error: 'NOT_FOUND', path: path }, 404);
    }
    // Every response carries the CORS headers (when the caller is the
    // site origin), including errors — the browser must be able to read
    // a 503 NO_API_KEY or a 404 to show it to the user.
    return withCors(res, request);
  }
};
