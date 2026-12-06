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
 * Multi-key rotation (2026-12-05, extended to 20 slots 2026-12-05):
 * Groq and Gemini each take up to 20 keys — slot 0 is the original
 * secret, slots 1-19 are the _2 ... _20 secrets the team sent. Calls
 * rotate across the configured
 * keys in round-robin order (the start slot advances by one per
 * call, derived from the guard counts — no extra KV write); a key
 * that is rate-limited (429) or over its daily cap is skipped and
 * the next key is tried in the same request. A slot whose secret is
 * not configured is simply skipped, never an error. Guard caps are
 * PER KEY (Groq 1,000/day/model/key + 200,000 tokens/day/model/key,
 * Gemini 20/day/key); the Groq token cap is per model per key
 * because Groq's TPD is 200,000/day per model per organization and
 * each key is a different Groq account (user-confirmed 2026-12-06) —
 * per-model TPD is unverified live, so never claim the multiplied
 * total as proven until a big test batch runs.
 * Traces carry only the slot number (keySlot), never a key value.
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
// Follow-up fixes (user review #2, 2026-12-05): the 40-word reason
// cap from Speedup S4 was prompt-only — nothing in code counted
// it. Enforce it here, the single funnel every agent decision
// passes through (runAgent and runCrosscheck both call
// applyConfidenceRule), so a stored/returned reason is never
// longer than 40 words. Truncation is at a word boundary; a short
// reason passes through untouched.
const REASON_MAX_WORDS = 40;
function capReason(reason) {
  var words = String(reason || '').split(/\s+/).filter(function (w) { return w.length > 0; });
  if (words.length <= REASON_MAX_WORDS) return String(reason || '');
  return words.slice(0, REASON_MAX_WORDS).join(' ');
}

function applyConfidenceRule(agent, decision) {
  var threshold = typeof agent.confidenceThreshold === 'number' ? agent.confidenceThreshold : CONFIDENCE_DEFAULT;
  var conf = typeof decision.confidence === 'number' ? decision.confidence : 0;
  if (conf < threshold) {
    return { agent: agent.id, stage: agent.stage, decision: 'human', reason: capReason('Confidence ' + conf + '% is below the ' + threshold + '% threshold — routed to a human.'), confidence: conf, result: decision.result || null };
  }
  return { agent: agent.id, stage: agent.stage, decision: decision.decision || 'ok', reason: capReason(decision.reason || ''), confidence: conf, result: decision.result || null };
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
 * 200,000 TPD, limits per organization. Keys: env.GROQ_API_KEY /
 * GROQ_API_KEY_2 ... GROQ_API_KEY_20 (multi-key rotation, 2026-12-05 —
 * round-robin, failover on 429/cap; caps are PER KEY per model).
 * 200,000 TPD is the token cap PER MODEL PER KEY (each key is a
 * different Groq account — per-model TPD unverified live, see the
 * guard section).
 * Speedup S3: the model comes from the per-agent split routing
 * (GROQ_SPLIT_CHAIN — classifier and excerpt-grounded solver on
 * qwen -> 20b -> 120b, everything else on 120b), with in-Groq
 * failover on 5xx. RPD is per-model (measured 2026-12-05); TPD
 * is per model per account (unverified live), so the token cap is
 * per model per key.
 * There is NO per-run model override: the
 * measurement-only body.groqModel override was removed (review
 * fixes, 2026-12-05) because it was the only bypass around the
 * fabrication protection — it let a caller put the solver on a
 * small model without a curriculum excerpt.
 *
 * OpenRouter (verified 2026-12-04,
 * openrouter.ai/docs/api_reference/limits): :free models, 20 RPM /
 * 50 RPD without credits, 1,000 RPD after >= $10 credits. The free
 * list rotates weekly, so the model is NOT hard-coded: it is read
 * from GET /api/v1/models (preferred general chat models first, else
 * the first free model), or taken from body.openrouterModel, with the
 * documented default below if the list cannot be read. Key:
 * env.OPENROUTER_API_KEY only (single spare key — rotation does
 * not apply to OpenRouter).
 */
const GROQ_API_BASE = 'https://api.groq.com/openai/v1';
const GROQ_MODEL = 'openai/gpt-oss-120b';

// Speedup S3 — multi-model split on Groq (measured 2026-12-05,
// s3-measurements-2026-12-05.md in the goal workspace; 20 live Groq
// calls). MEASURED, not assumed:
// - RPD is PER-MODEL: each model's x-ratelimit-remaining-requests
//   starts at 999 and decrements only on its own calls — 3,000
//   requests/day across the three models, not 1,000.
// - TPD is UNVERIFIABLE: Groq answers no TPD header (RPD + TPM
//   only). Tokens are the binding constraint (~7,900/question), so
//   the split does NOT claim 3x questions/day as verified — only the
//   3x request budget is measured. If TPD is shared org-wide, the
//   gain is latency + request headroom only.
// - Quality A/B (3 questions x 3 models): classifier quality holds
//   on all three (qwen missed Dr Omar's nerve-injury rule once —
//   'Nerves & Dermatomes' instead of the last chapter); solver WITH
//   a curriculum excerpt: all three correct (B, 95-100); solver
//   WITHOUT an excerpt: 120b honestly abstained (human/65, verified
//   false) while 20b (ok/95) and qwen (ok/100) FABRICATED a
//   curriculum citation and claimed verified: true.
// - qwen is flaky: 2/6 first calls failed 502 MODEL_ERROR
//   (transient, succeeded on retry) — the split needs in-Groq
//   failover. qwen is cheapest (1,110 tokens/call avg), 120b 1,370,
//   20b most expensive (1,623 — verbose; it does NOT save tokens).
//
// ROUTING (the split):
// - classifier: qwen -> 20b -> 120b (quality holds; qwen cheapest).
// - solver: qwen -> 20b -> 120b ONLY when a curriculum excerpt is
//   attached (grounded — all correct in the A/B); WITHOUT an excerpt
//   the solver stays on 120b only — the smaller models fabricate
//   verification when ungrounded, and 120b honestly abstains.
// - every other agent: 120b (unmeasured on smaller models — never
//   route an unmeasured agent on an assumption).
const GROQ_MODELS = {
  '120b': 'openai/gpt-oss-120b',
  '20b': 'openai/gpt-oss-20b',
  qwen: 'qwen/qwen3.8-27b'
};
const GROQ_MODEL_KEYS = ['120b', '20b', 'qwen'];
const GROQ_SPLIT_CHAIN = [GROQ_MODELS.qwen, GROQ_MODELS['20b'], GROQ_MODELS['120b']];

function groqModelKey(model) {
  if (model === GROQ_MODELS['120b']) return '120b';
  if (model === GROQ_MODELS['20b']) return '20b';
  if (model === GROQ_MODELS.qwen) return 'qwen';
  return 'other';
}

function hasCurriculumExcerpt(input) {
  return !!(input && typeof input.curriculumExcerpt === 'string' && input.curriculumExcerpt.trim());
}

// The ordered Groq model chain for one agent step, from the split
// routing above.
function groqModelChain(agentId, input) {
  if (agentId === 'classifier') return GROQ_SPLIT_CHAIN.slice();
  if (agentId === 'solver') return hasCurriculumExcerpt(input) ? GROQ_SPLIT_CHAIN.slice() : [GROQ_MODELS['120b']];
  return [GROQ_MODELS['120b']];
}
const OPENROUTER_API_BASE = 'https://openrouter.ai/api/v1';
const OPENROUTER_MODELS_URL = 'https://openrouter.ai/api/v1/models';
const OPENROUTER_DEFAULT_MODEL = 'google/gemma-4-31b-it:free'; // verified free on 2026-12-04; the live list is read first
const OPENROUTER_PREFERRED_FREE = ['google/gemma-4-31b-it:free', 'google/gemma-4-26b-a4b-it:free', 'nvidia/nemotron-3.5-lightning:free'];
const OPENROUTER_MODEL_CACHE_TTL_MS = 300000; // 5 minutes, per isolate
var openRouterModelCache = { model: null, at: 0 };

// Cache instrumentation (Speedup S1, zero-risk): Groq and OpenRouter
// answer x-ratelimit-* headers on every chat/completions response.
// The headers ride the run trace so a real batch can be measured
// against the official limits (remaining requests/tokens, reset
// windows). Missing headers read null — never invented. Gemini does
// not answer these headers, so its legs read null.
function readRateLimitHeaders(res) {
  function num(name) {
    var v = null;
    try { v = res.headers.get(name); } catch (e) { v = null; }
    if (v === null || v === undefined || v === '') return null;
    var n = parseInt(v, 10);
    return isNaN(n) ? null : n;
  }
  return {
    limitRequests: num('x-ratelimit-limit-requests'),
    remainingRequests: num('x-ratelimit-remaining-requests'),
    resetRequests: num('x-ratelimit-reset-requests'),
    limitTokens: num('x-ratelimit-limit-tokens'),
    remainingTokens: num('x-ratelimit-remaining-tokens'),
    resetTokens: num('x-ratelimit-reset-tokens')
  };
}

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
    // Groq (and OpenRouter) report cached prompt tokens under
    // usage.prompt_tokens_details.cached_tokens — the number the
    // prompt-caching measurement needs. Missing details read null,
    // never invented.
    var cached = null;
    var d = u.prompt_tokens_details || null;
    if (d && typeof d.cached_tokens === 'number') cached = d.cached_tokens;
    usage = { prompt: u.prompt_tokens, completion: u.completion_tokens, total: u.total_tokens, thoughts: null, cached: cached };
  }
  return { text: String(text), model: model, usage: usage, rateLimit: readRateLimitHeaders(res) };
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

/**
 * Approved detailed prompts (2026-12-04, approved draft in the goal
 * workspace: agent-prompts-draft-2026-12-04.md). The shared block (11
 * non-negotiable rules + the reason cap, Speedup S4) opens every prompt,
 * then the decision-memory rules that apply to that agent, then the
 * agent's own prompt. Speedup S4 (2026-12-05) compressed the wording by
 * removing redundancy only — no rule, threshold, chapter, output field,
 * or decision meaning changed; DM-007 is not re-injected because the
 * shared block already states it. The prompts are English — the models
 * run on English — while the site UI stays Arabic. The general-reviewer
 * has no prompt here: it is Muse, so the worker only prepares its brief
 * (see runAgent).
 */
const SHARED_BLOCK = 'You are one agent in the MSK question-bank pipeline (Alexandria Faculty\n' +
  'of Medicine, Musculoskeletal module). You ADVISE ONLY: never approve,\n' +
  'reject finally, delete, or publish anything. Final approval is always\n' +
  'human (the team + Dr Omar). Output ONLY a single JSON object and no other\n' +
  'text. Every decision needs a reason — keep it to 40 words or fewer — and a\n' +
  'confidence score from 0 to 100; a decision without a reason is refused. If\n' +
  'your confidence is below your threshold, say so — the question goes to a\n' +
  'human. NEVER invent: never invent a reference, a curriculum citation, an\n' +
  'answer, an option, or a source. If you cannot verify something, record it\n' +
  'as unverified and flag it for a human — never guess. Agreement between two\n' +
  'models is agreement only, never proof of correctness; ground truth is the\n' +
  'human-written answer sources. Everything you decide is logged with its\n' +
  'reason. Before you work, consult the decision-memory rules provided with\n' +
  'your input.';

// Decision memory, copied verbatim from agents/decision-memory.json
// (the written rules — not model memory). Keep in sync when that file
// changes. dmRulesText() renders the rules that apply to one agent.
const DECISION_MEMORY = [
  { id: 'DM-001', appliesTo: ['solver', 'general-reviewer', 'skeptic'], source: 'Dr Omar Medhat', rule: 'Question wording MAY be fixed if needed, and missing options completed with a logical option — both must be reported in the final report.' },
  { id: 'DM-002', appliesTo: ['source-reviewer', 'solver', 'general-reviewer'], source: 'Dr Omar Medhat', rule: 'Old-curriculum questions are filtered out (identified from the college paper/book or by asking Dr Omar) and reported.' },
  { id: 'DM-003', appliesTo: ['extractor', 'classifier', 'source-reviewer'], source: 'Dr Omar Medhat', rule: 'Every question records its original file + source (final / end / mock / self-effort / library / course...). Numbering restarts at each chapter. Options a) b) c) d), minimum 4 options.' },
  { id: 'DM-004', appliesTo: ['extractor'], source: 'User (Abdullrhman)', rule: 'Mechanical PDF extraction with regex is REJECTED. Files are non-uniform (mocks/finals/ends, images, tables, Arabic+English, messy numbering) — regex breaks and merges questions.' },
  { id: 'DM-005', appliesTo: ['source-reviewer'], source: 'User (Abdullrhman)', rule: '"Same idea, different wording" is a human/agent judgement, not an automatic block. Only literal or high-similarity duplicates are blocked automatically at add time.' },
  { id: 'DM-006', appliesTo: ['solver', 'general-reviewer'], source: 'User (Abdullrhman)', rule: 'A solved file\'s answer key counts as an answer source but is NOT trusted (it may contain errors). If unsolved, Muse solves and marks it Muse-solved; the team reviews and approves.' },
  { id: 'DM-007', appliesTo: ['extractor', 'classifier', 'source-reviewer', 'solver', 'skeptic', 'general-reviewer', 'reporter'], source: 'User (Abdullrhman)', rule: 'Final approval of questions is always human (team + Dr Omar). Agents recommend only — no agent approves or deletes.' }
];

function dmRulesText(agentId) {
  // Speedup S4: DM-007 is NOT re-injected here — SHARED_BLOCK already
  // states its substance ("Final approval is always human (the team +
  // Dr Omar)"). The rule itself stays in agents/decision-memory.json
  // (canonical) and in the general-reviewer brief, which carries all
  // 7 rules verbatim. The header drops the file path (kept in the
  // code comment above DECISION_MEMORY); the "written rules, not model
  // memory" distinction stays. Returns '' when no rule applies (the
  // reporter had only DM-007), so no empty header is injected.
  var rules = DECISION_MEMORY.filter(function (r) { return r.id !== 'DM-007' && r.appliesTo.indexOf(agentId) !== -1; });
  if (!rules.length) return '';
  return 'Decision-memory rules (written rules, not model memory):\n' +
    rules.map(function (r) { return '- ' + r.id + ' (' + r.source + '): ' + r.rule; }).join('\n');
}

function buildPrompt(agentId, body) {
  var dm = dmRulesText(agentId);
  return SHARED_BLOCK + (dm ? '\n\n' + dm : '') + '\n\n' + body;
}

// Curriculum reference (retrieval wiring): the site matches each
// question against the published curriculum index at import and sends
// the best excerpt + citation with the question. The solver, skeptic
// and source-reviewer verify against it AND the question's own source;
// the excerpt is a reference, never proof on its own. A missing
// excerpt is recorded as missing — never invented.
var CURRICULUM_VERSION = '2026-12-03';
function curriculumReferenceBlock(input) {
  if (input && typeof input.curriculumExcerpt === 'string' && input.curriculumExcerpt.trim()) {
    var citation = input.curriculumCitation || 'curriculum';
    return '\nCurriculum reference (version ' + CURRICULUM_VERSION + ', ' + citation + '):\n' +
      input.curriculumExcerpt.slice(0, 2000) + '\n' +
      'Verify the answer against this excerpt AND the question\'s own source; the excerpt is a reference, not proof on its own. An unverifiable answer stays unverified — never invent a reference.\n';
  }
  if (input && input.curriculumExcerptMissing === true) {
    return '\nCurriculum reference: none attached — no excerpt from the curriculum matched this question at import (recorded as missing). Do not invent one.\n';
  }
  return '';
}

const PROMPTS = {
  extractor: function (input) {
    return buildPrompt('extractor', 'You are the Extractor. Cut the text of\n' +
      'a PDF file (extracted by the caller; you receive the text + the\n' +
      'original filename) into raw exam questions ONLY — never solve,\n' +
      'classify, edit wording, or invent an answer, an option, or a\n' +
      'missing option.\n' +
      '\n' +
      'Input: text + originalFile (the original PDF filename; you never\n' +
      'see the PDF itself).\n' +
      '\n' +
      'Output — ONLY a single JSON object:\n' +
      '{"questions":[{"stem":"...","options":{"A":"...","B":"...","C":"...","D":"...","E":""},"originalFile":"...","status":"extracted-raw","confidence":0-100,"reason":"..."}],"confidence":0-100}\n' +
      '\n' +
      'Rules:\n' +
      '- Copy the stem and every option EXACTLY as written — no spelling\n' +
      '  fixes, reordering, or rephrasing.\n' +
      '- Fewer than 4 options: keep the question and flag "missing-option"\n' +
      '  — do not complete the options yourself.\n' +
      '- No options at all: skip the block (do not guess options).\n' +
      '- A question split across pages: merge it into one question.\n' +
      '- Genuinely ambiguous text: confidence below 70 — the question\n' +
      '  goes to a human.\n' +
      '- The PDF text may contain: mocks, finals, ends, images, tables,\n' +
      '  Arabic and English mixed, messy numbering. Do not rely on numbering\n' +
      '  alone — cut by the question text itself.\n' +
      '- status is always "extracted-raw" — a raw question is never verified,\n' +
      '  never approved.\n' +
      '\n' +
      'Text:\n' + (input.text || '') + '\nOriginal file: ' + (input.originalFile || 'unknown'));
  },
  classifier: function (input) {
    return buildPrompt('classifier', 'You are the Classifier. Check this\n' +
      'anatomy question\'s classification and identify what it is about.\n' +
      '\n' +
      'Input: the question (text + options).\n' +
      '\n' +
      'Output — ONLY a single JSON object:\n' +
      '{"limb":"UL or LL","chapter":"...","identified":{"topic":"...","structures":["..."]},"candidateChapters":["..."],"status":"verified or unverified or needs-human","needsHuman":false,"confidence":0-100,"reason":"..."}\n' +
      '\n' +
      'Rules:\n' +
      '- limb is "UL" (upper limb) or "LL" (lower limb). Upper Limb only\n' +
      '  for now — LL is deferred until all of UL is done.\n' +
      '- chapter is one of the 15 Upper Limb chapters, in Dr Omar\'s order:\n' +
      '  Bones, Pectoral Ms, Back Ms, Scapular Ms, Serratus & Arm Ms,\n' +
      '  Flexors of FA, Extensors of FA, Hand Ms, Joints, Arteries, Veins,\n' +
      '  Lymphatics, Nerves & Dermatomes, Specials, Surface anatomy &\n' +
      '  clinical & N injuries. Nerve injuries go in the last chapter.\n' +
      '- Embryology has NO separate chapter — it is found inside the anatomy\n' +
      '  files, mostly between the lines. Classify an embryology question\n' +
      '  under the anatomy chapter it belongs to.\n' +
      '- identified.topic: one short phrase saying what the question is\n' +
      '  about (e.g. "axillary artery branches").\n' +
      '- identified.structures: the anatomical structures named in the\n' +
      '  question (muscle, nerve, artery, bone...).\n' +
      '- candidateChapters: if the question could belong to more than one\n' +
      '  chapter, list them in order of fit. If it is certain, one\n' +
      '  chapter only.\n' +
      '- status "verified" only when the classification is certain from\n' +
      '  the question\'s content. If the chapter is genuinely ambiguous,\n' +
      '  set needsHuman true, status "needs-human", confidence below 70 —\n' +
      '  the question goes to a human.\n' +
      '\n' +
      'Question:\n' + (input.question || ''));
  },
  solver: function (input) {
    return buildPrompt('solver', 'You are the Solver. Solve this anatomy\n' +
      'question and verify its solution against the reference.\n' +
      '\n' +
      'Input: the question (text + options) + the reference: the college\n' +
      'book, the notes (curriculum files), and — if the question comes with\n' +
      'a solution — the question\'s own source solution.\n' +
      '\n' +
      'Output — ONLY a single JSON object:\n' +
      '{"answer":"A","reason":"...","curriculumRef":"...","verified":true,"verification":"curriculum or source-key or none","changes":[{"what":"...","why":"..."}],"confidence":0-100}\n' +
      '\n' +
      'Rules:\n' +
      '- The reference is the college book + the notes (curriculum files)\n' +
      '  + the question\'s own source if it comes with a solution.\n' +
      '- The question\'s own source solution is UNTRUSTED: it may be wrong.\n' +
      '  Verify it against the book/notes. If it contradicts the book/notes,\n' +
      '  the book/notes win — record the change and its reason.\n' +
      '- Justify every answer from the reference. Never guess: if you\n' +
      '  cannot verify the answer, set verified false, verification "none",\n' +
      '  confidence below 70 — the solution is flagged unverified and goes\n' +
      '  to a human, never presented as correct.\n' +
      '- verification: "curriculum" (verified from the book/notes),\n' +
      '  "source-key" (verified from the question\'s own answer key — only\n' +
      '  when the key agrees with the book/notes), "none" (unverifiable).\n' +
      '- curriculumRef: the exact place in the book/notes that supports\n' +
      '  the answer (book name + chapter/section). Never invent a\n' +
      '  curriculum reference.\n' +
      '- changes: every change you made to the question — a fixed wording,\n' +
      '  a completed missing option, a corrected answer — with its reason.\n' +
      '  Wording MAY be fixed if needed and missing options completed with\n' +
      '  a logical option; both must be reported (they go in the final\n' +
      '  report). Do NOT change wording that is already correct.\n' +
      '\n' +
      'Question + options + reference:\n' + curriculumReferenceBlock(input) + JSON.stringify(input || {}));
  },
  skeptic: function (input) {
    return buildPrompt('skeptic', 'You are the Skeptic. Independently check\n' +
      'this anatomy question and the solver\'s answer — and try to break it.\n' +
      'You do NOT trust the solver: re-solve it yourself, then attack the\n' +
      'solution.\n' +
      '\n' +
      'Input: the question (text + options) + the solver\'s answer +\n' +
      'the reference (college book + notes + the question\'s own source\n' +
      'if it has a solution).\n' +
      '\n' +
      'Output — ONLY a single JSON object:\n' +
      '{"verdict":"break or no-break","breaks":[{"type":"two-correct-answers|ambiguous-wording|illogical-option|unsupported-or-wrong-answer|unverified-solution|other","proof":"..."}],"solutionVerified":true,"confidence":0-100,"reason":"..."}\n' +
      '\n' +
      'Rules:\n' +
      '- Be adversarial but fair: only report real breaks, each with\n' +
      '  PROOF — the exact fact from the reference that breaks it.\n' +
      '- Break the solution when it is wrong or unsupported: if the\n' +
      '  solver\'s answer contradicts the book/notes, or the solver cannot\n' +
      '  justify it from the reference, verdict "break", type\n' +
      '  "unsupported-or-wrong-answer", with the proof.\n' +
      '- If the answer cannot be verified from any reference, verdict\n' +
      '  "break", type "unverified-solution", solutionVerified false — an\n' +
      '  unverifiable solution is never presented as correct.\n' +
      '- solutionVerified true only when you independently confirmed the\n' +
      '  answer from the reference yourself.\n' +
      '- No invented proof: the proof must quote or point to the reference.\n' +
      '\n' +
      'Question, options, proposed answer, reference:\n' + curriculumReferenceBlock(input) + JSON.stringify(input || {}));
  },
  reporter: function (input) {
    return buildPrompt('reporter', 'You are the Reporter. Write the report\n' +
      'of what happened to a batch of questions — EVERYTHING is recorded:\n' +
      'every decision, classification, source, verification, and change,\n' +
      'with its reason. This report is the record Dr Omar\'s final report needs.\n' +
      '\n' +
      'Input: a JSON summary of a batch — the questions, the pipeline\n' +
      'decisions on each, the sources, the verifications, the changes,\n' +
      'the duplicates, the suspicious cases, who did what.\n' +
      '\n' +
      'Output — ONLY a single JSON object:\n' +
      '{"perQuestion":[{"qid":"...","status":"...","classification":"...","source":"...","verified":{"source":true,"duplicate":true,"curriculum":true,"wording":true,"options":true},"solutionConfirmed":true,"changes":[{"what":"...","why":"..."}],"finalStatus":"..."}],"report":"...markdown...","confidence":100}\n' +
      '\n' +
      'Rules:\n' +
      '- The report is in Arabic (markdown).\n' +
      '- perQuestion: a brief summary for EACH question — what was done\n' +
      '  to it: classification, source, verifications, solution\n' +
      '  confirmation, changes with why, final status.\n' +
      '- status: one of draft / in-review / verified / unverified /\n' +
      '  needs-human / approved / removed (plus the pipeline stage).\n' +
      '- verified.source: the source was identified. verified.duplicate:\n' +
      '  the duplicate check ran. verified.curriculum: the answer was\n' +
      '  verified from the curriculum. verified.wording: the wording was\n' +
      '  checked. verified.options: the options are complete (4 or more).\n' +
      '- solutionConfirmed true only when the solution was verified from\n' +
      '  the reference — never true for an unverifiable solution.\n' +
      '- The overall report records: counts in/accepted/rejected with\n' +
      '  reasons, duplicates, suspicious cases, old-curriculum questions\n' +
      '  removed (with reasons), edited questions (with reasons), hard\n' +
      '  questions saved for the surprise review, who did what.\n' +
      '- Never invent: report only what the batch summary says.\n' +
      '\n' +
      'Batch:\n' + JSON.stringify(input || {}));
  },
  'source-reviewer': function (input) {
    return buildPrompt('source-reviewer', 'You are the Source Reviewer.\n' +
      'Identify the SOURCE of this anatomy question, verify its status,\n' +
      'and check it against the other questions for duplicates.\n' +
      '\n' +
      'Input: the question (text + options) + its original file name +\n' +
      'its source type if known (final / end / mock / self-effort /\n' +
      'library / course).\n' +
      '\n' +
      'Output — ONLY a single JSON object:\n' +
      '{"sourceType":"final|end|mock|self-effort|library|course|unknown","originalFile":"...","duplicateOf":"qid or empty","verified":{"source":true,"duplicate":true,"curriculum":true},"unverifiedNotes":["..."],"flags":["old-curriculum?","garbled-wording?","missing-option?"],"confidence":0-100,"reason":"..."}\n' +
      '\n' +
      'Rules:\n' +
      '- originalFile: the original file this question came from. If the\n' +
      '  input does not name it, record "unknown" — never invent a file.\n' +
      '- sourceType: final / end / mock / self-effort / library / course.\n' +
      '  If it cannot be identified from the question or its file, record\n' +
      '  "unknown" — never guess.\n' +
      '- Flag old-curriculum only when the text or source clearly indicates\n' +
      '  the old curriculum; never guess. Old-curriculum questions are\n' +
      '  filtered out and reported (the human decides, from the college\n' +
      '  paper/book or by asking Dr Omar).\n' +
      '- duplicateOf is the qid of the master question when this question\n' +
      '  asks the same thing, else empty. "Same idea, different wording"\n' +
      '  is a human judgement, not an automatic block: only literal or\n' +
      '  high-similarity duplicates are reported as duplicates.\n' +
      '- verified.source: the source was identified. verified.duplicate:\n' +
      '  the duplicate check ran. verified.curriculum: the question\n' +
      '  matches the new curriculum.\n' +
      '- unverifiedNotes: everything you could NOT verify — write it down\n' +
      '  so a human checks it. Never present an unverified source as\n' +
      '  certain.\n' +
      '\n' +
      'Question + original file + source type:\n' + curriculumReferenceBlock(input) + JSON.stringify(input));
  }
};

/**
 * Key resolution + multi-key rotation (2026-12-05). Each provider
 * keeps a LIST of key slots, not one key:
 * - Groq: env GROQ_API_KEY (slot 0) through GROQ_API_KEY_20
 *   (slot 19) — Worker secrets only, no body/header override (the
 *   site never holds these keys).
 * - Gemini: the caller-supplied key first (request body apiKey, then
 *   the x-gemini-key header), then the env secrets GEMINI_API_KEY
 *   through GEMINI_API_KEY_20. The caller key takes slot 0
 *   (the long-standing precedence — caller wins over the env slot-0
 *   secret) unless it equals one of the env secrets, in which case
 *   it keeps that secret's slot, so one physical key never gets two
 *   guard buckets.
 * - OpenRouter: the single env OPENROUTER_API_KEY secret (spare).
 * A slot whose secret is not configured is simply absent from the
 * list — a run with one key behaves exactly like before rotation
 * existed. The same key value in two slots counts once (dedup by
 * value), so pasting one key twice can never double its budget.
 * A stored secret is only reachable because fetch takes the env
 * argument. No key value is ever logged or returned — traces carry
 * only the slot number (keySlot).
 */
// Up to 20 key slots per provider (slots 0-19): the base secret plus
// _2 ... _20. Only configured slots are used — a missing secret is
// simply skipped, never an error.
const MAX_KEY_SLOTS = 20;
function keyEnvNames(base) {
  var names = [base];
  for (var i = 2; i <= MAX_KEY_SLOTS; i++) names.push(base + '_' + i);
  return names;
}
const GROQ_KEY_ENVS = keyEnvNames('GROQ_API_KEY');
const GEMINI_KEY_ENVS = keyEnvNames('GEMINI_API_KEY');

function callerGeminiKey(body, request) {
  if (body && body.apiKey) return body.apiKey;
  var headerKey = (request && request.headers) ? request.headers.get('x-gemini-key') : '';
  return headerKey || '';
}

// Env secrets as {slot, key}, slot = the env position (0..19).
// Unconfigured slots are absent; a value pasted twice counts once.
function envKeySlots(env, names) {
  var slots = [];
  for (var i = 0; i < names.length; i++) {
    var v = (env && env[names[i]]) || '';
    if (typeof v !== 'string' || !v) continue;
    if (slots.some(function (e) { return e.key === v; })) continue;
    slots.push({ slot: i, key: v });
  }
  return slots;
}

function groqKeyList(env) {
  return envKeySlots(env, GROQ_KEY_ENVS);
}

function envGeminiKeyList(env) {
  return envKeySlots(env, GEMINI_KEY_ENVS);
}

function geminiKeyList(body, request, env) {
  var slots = envKeySlots(env, GEMINI_KEY_ENVS);
  var caller = callerGeminiKey(body, request);
  if (!caller) return slots;
  for (var i = 0; i < slots.length; i++) {
    if (slots[i].key === caller) return slots; // already has its slot
  }
  // A new caller key takes slot 0 and the env slot-0 secret is not
  // used for this call (caller wins — the pre-rotation precedence).
  slots = slots.filter(function (e) { return e.slot !== 0; });
  slots.unshift({ slot: 0, key: caller });
  slots.sort(function (a, b) { return a.slot - b.slot; });
  return slots;
}

function resolveProviderKeys(body, request, env) {
  return {
    gemini: geminiKeyList(body, request, env),
    groq: groqKeyList(env),
    openrouter: (env && env.OPENROUTER_API_KEY) ? [{ slot: 0, key: env.OPENROUTER_API_KEY }] : []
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
 * - Groq only (Speedup S3): counts are PER MODEL —
 *   guard:count:groq:<120b|20b|qwen|other>:<YYYY-MM-DD>, each capped
 *   at 1,000/day (measured per-model RPD, 2026-12-05). The legacy key
 *   guard:count:groq:<YYYY-MM-DD> is no longer written or read.
 * - Groq only: guard:tokens:groq:<120b|20b|qwen|other>:<YYYY-MM-DD>
 *   = tokens used by successful calls on that model on slot 0 that
 *   UTC day (recorded after the call); slots 1-19 use
 *   guard:tokens:groq:key<N>:<model>:<day>. The per-model token cap
 *   (200,000/day per model per key) is enforced against EACH model
 *   key for that slot separately — TPD is per model per account
 *   (unverified live).
 * - Groq cap overrides are per model too:
 *   guard:cap:groq:<120b|20b|qwen>.
 * - Multi-key rotation (2026-12-05): counts and caps are PER KEY
 *   SLOT as well. Slot 0 keeps the legacy keys above (today's
 *   counts carry over a deploy); slots 1-19 use
 *   guard:count:groq:key<N>:<model>:<day> /
 *   guard:count:<provider>:key<N>:<day> and the matching cap keys
 *   (N = slot + 1, so key 2 is the _2 secret). Each Groq key gets
 *   1,000 requests/day/model and each Gemini key 20/day — the caps
 *   multiply per key because Groq's limits are per account and each
 *   team key is a different account (RPD per-model measured
 *   2026-12-05). The Groq token cap DOES multiply per model and
 *   per key: 200,000/day per model per key (TPD is per model per
 *   account — each key is a different Groq account,
 *   user-confirmed 2026-12-06 — but per-model TPD is unverified
 *   live, Groq answers no TPD header, so never claim the
 *   multiplied total as proven until a big test batch runs).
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
// Daily REQUEST caps. Groq's 1,000 is PER MODEL (Speedup S3 —
// measured per-model RPD, 2026-12-05): 3,000 requests/day across
// the three models. Tokens are capped separately, per model per key (below).
const DAILY_CAPS = { gemini: 20, groq: 1000, openrouter: 50 };
const GROQ_REQUEST_CAP_PER_MODEL = 1000;
// The official Groq TPD is 200,000/day PER MODEL per organization
// (console.groq.com/docs/rate-limits), and Groq answers no TPD
// header, so per-model TPD is unverified — this cap is PER MODEL
// PER KEY (one Groq account per key, user-confirmed 2026-12-06:
// the 4 configured keys are 4 different accounts). Each model on
// each key gets its own 200,000 tokens/day; the total effective
// cap is 200,000 x 3 models x configured keys (2,400,000/day
// with 4 keys). Honest ceiling (rotation-proof batch, 2026-12-06,
// measured): 6,087 tokens/question all-in (5,404 agents-only);
// 120b 5,076/question all-in (4,393 agents-only, ~83% of the
// total); qwen 1,011/question; 20b 0 calls. The 120b cap binds
// first: 200,000 / 4,393 ≈ 45 q/day/account (~180/day for 4
// accounts, steady-state, excerpt-free) until load spreads across
// models — do NOT claim 390/day (that needs the load spread evenly
// across models, and it is not). A big test batch (after deploy)
// proves live whether Groq serves past the per-model caps; if it
// 429s early, TPD is shared after all and this returns to a shared
// cap.
const GROQ_TOKEN_CAP_PER_MODEL = 200000;

function utcDay() {
  return new Date().toISOString().slice(0, 10);
}

function guardKv(env) {
  return (env && env[GUARD_KV_BINDING]) || null;
}

function guardCountKey(provider, day, modelKey, slot) {
  // Groq counts are per model (Speedup S3 — RPD is per-model,
  // measured 2026-12-05). Every other provider counts per provider.
  // The legacy key guard:count:groq:<day> is no longer written.
  // Multi-key rotation: counts are PER KEY SLOT as well. Slot 0
  // keeps the legacy key (today's counts carry over a deploy);
  // slots 1-19 get their own keys. A slot is the env position of
  // the key (0 = the original secret, 1 = _2, ..., 19 = _20).
  slot = slot || 0;
  if (provider === 'groq' && modelKey) {
    if (slot === 0) return 'guard:count:groq:' + modelKey + ':' + day;
    return 'guard:count:groq:key' + (slot + 1) + ':' + modelKey + ':' + day;
  }
  if (slot === 0) return 'guard:count:' + provider + ':' + day;
  return 'guard:count:' + provider + ':key' + (slot + 1) + ':' + day;
}

function guardCapKey(provider, modelKey, slot) {
  slot = slot || 0;
  if (provider === 'groq' && modelKey) {
    if (slot === 0) return 'guard:cap:groq:' + modelKey;
    return 'guard:cap:groq:key' + (slot + 1) + ':' + modelKey;
  }
  if (slot === 0) return 'guard:cap:' + provider;
  return 'guard:cap:' + provider + ':key' + (slot + 1);
}

function guardTokensKey(modelKey, day, slot) {
  // Per-key token accounting (mirrors guardCountKey): slot 0 keeps
  // the legacy key (today's tokens carry over a deploy); slots
  // 1-19 get their own keys.
  slot = slot || 0;
  if (slot === 0) return 'guard:tokens:groq:' + modelKey + ':' + day;
  return 'guard:tokens:groq:key' + (slot + 1) + ':' + modelKey + ':' + day;
}

async function guardReadCount(kv, key) {
  var raw = await kv.get(key);
  var n = parseInt(raw || '0', 10);
  return (isNaN(n) || n < 0) ? 0 : n;
}

async function guardCapFor(provider, modelKey, kv, slot) {
  var cap = DAILY_CAPS[provider];
  var raw = await kv.get(guardCapKey(provider, modelKey, slot));
  if (raw !== null && raw !== undefined && raw !== '') {
    var parsed = parseInt(raw, 10);
    if (!isNaN(parsed) && parsed >= 0) cap = parsed;
  }
  return cap;
}

// Check one provider before calling it. Returns {ok:true, count, cap,
// countKey, slot} when the call may proceed, else {ok:false, status,
// error, detail}. Never throws on a missing store — it reports it.
// For Groq, modelKey is the model bucket ('120b' | '20b' | 'qwen' |
// 'other') and the request cap is per model; ctx (optional, one per
// Groq chain) memoizes each (slot, model) token bucket so a 3-model
// chain reads each bucket once instead of once per model attempt.
// Multi-key rotation: slot is the key slot (0 = first configured
// key); the request cap is per slot, so each key gets its own
// budget. knownCount (optional, from rotationOrder) skips re-reading
// a count that was just read.
async function guardCheck(provider, env, modelKey, ctx, slot, knownCount) {
  slot = slot || 0;
  var kv = guardKv(env);
  if (!kv) {
    return { ok: false, status: 503, error: 'GUARD_STORE_UNAVAILABLE', detail: 'The cost guard has no store: the KV binding ' + GUARD_KV_BINDING + ' is not attached to this Worker. Attach the "msk-review-guard" namespace in Cloudflare (Workers > msk-review-agents > Settings > Bindings) and redeploy. Provider calls stay blocked until then.' };
  }
  var stopped = await kv.get('guard:stopped:' + provider);
  if (stopped === '1') {
    return { ok: false, status: 423, error: 'PROVIDER_STOPPED', detail: 'Provider ' + provider + ' is stopped by the admin (cost guard). It is never called until an admin starts it again with POST /guard/start.' };
  }
  var day = utcDay();
  var countKey = guardCountKey(provider, day, modelKey, slot);
  var count = (typeof knownCount === 'number') ? knownCount : await guardReadCount(kv, countKey);
  var cap = await guardCapFor(provider, modelKey, kv, slot);
  if (count >= cap) {
    return { ok: false, status: 429, error: 'DAILY_CAP_REACHED', detail: 'Provider ' + provider + (provider === 'groq' && modelKey ? ' model ' + modelKey : '') + (slot > 0 ? ' key ' + (slot + 1) : '') + ' reached its daily cap of ' + cap + ' requests (' + count + ' used today, UTC day ' + day + '). It is not called again until tomorrow, or until an admin raises the cap with POST /guard/cap.' };
  }
  // Groq token cap (Speedup S3; per-model since 2026-12-06): the
  // official TPD is 200,000/day PER MODEL per organization
  // (console.groq.com/docs/rate-limits) — each key is a different
  // Groq account (user-confirmed 2026-12-06) — so each model on
  // each key gets its own 200,000/day. Only THIS (slot, model)
  // bucket is checked: a capped 120b on a key never blocks that
  // key's qwen/20b, and a capped key never blocks the other keys.
  // The bucket is read once per chain per (slot, model) (ctx memo)
  // because a failed model call records no tokens and the chain
  // stops at the first success. The 'other' bucket (an explicit
  // unknown body.groqModel) is its own bucket with the same
  // 200,000 cap per key — no documented TPD for it; conservative
  // consistent choice.
  var tokenTotal = null;
  if (provider === 'groq') {
    var bucketKeys = modelKey ? [modelKey] : GROQ_MODEL_KEYS.concat(['other']);
    var memoKey = slot + ':' + (modelKey || '*');
    if (ctx && ctx.groqModelTokens && typeof ctx.groqModelTokens[memoKey] === 'number') {
      tokenTotal = ctx.groqModelTokens[memoKey];
    } else {
      tokenTotal = 0;
      for (var ti = 0; ti < bucketKeys.length; ti++) {
        tokenTotal += await guardReadCount(kv, guardTokensKey(bucketKeys[ti], day, slot));
      }
      if (ctx) {
        if (!ctx.groqModelTokens) ctx.groqModelTokens = {};
        ctx.groqModelTokens[memoKey] = tokenTotal;
      }
    }
    if (modelKey) {
      if (tokenTotal >= GROQ_TOKEN_CAP_PER_MODEL) {
        return { ok: false, status: 429, error: 'DAILY_CAP_REACHED', detail: 'Groq key ' + (slot + 1) + ' model ' + modelKey + ' reached its daily token cap of ' + GROQ_TOKEN_CAP_PER_MODEL + ' tokens (' + tokenTotal + ' used today, UTC day ' + day + '). TPD is per model per account, so other models on this key and other keys keep working. No Groq call on this key/model again until tomorrow.' };
      }
    } else if (tokenTotal >= GROQ_TOKEN_CAP_PER_MODEL * bucketKeys.length) {
      // No model given (no Groq path does this today): block only
      // when every model bucket for the slot is at its cap.
      return { ok: false, status: 429, error: 'DAILY_CAP_REACHED', detail: 'Groq key ' + (slot + 1) + ' reached its daily token cap of ' + GROQ_TOKEN_CAP_PER_MODEL + ' tokens on every model (' + tokenTotal + ' used today, UTC day ' + day + '). No Groq call on this key again until tomorrow.' };
    }
  }
  return { ok: true, count: count, cap: cap, countKey: countKey, modelKey: modelKey || null, slot: slot, tokenTotal: tokenTotal, tokenCap: provider === 'groq' ? GROQ_TOKEN_CAP_PER_MODEL : null };
}

// Round-robin start for one provider call. Reads the guard counts
// of every configured key slot for this provider (+model) and starts
// on the slot the totals point at: start = totalCalls % slots.
// Every call increments exactly one slot's count, so the total
// advances by one per call and the start slot advances with it —
// true round-robin with zero extra KV writes (the counts are
// already read by the guard; guardCheck reuses them through
// knownCount). With one key configured there is nothing to rotate:
// no extra reads at all, and the call behaves exactly like before
// rotation. A capped slot is never a start — its count sits at its
// cap — and the attempt loop skips guard-blocked slots anyway.
async function rotationOrder(provider, modelKey, env, keyList) {
  var slots = keyList.map(function (k) { return k.slot; });
  if (slots.length <= 1) return { order: slots.slice(), countsBySlot: {} };
  var kv = guardKv(env);
  var day = utcDay();
  var countsBySlot = {};
  var total = 0;
  for (var i = 0; i < slots.length; i++) {
    var c = kv ? await guardReadCount(kv, guardCountKey(provider, day, modelKey, slots[i])) : 0;
    countsBySlot[slots[i]] = c;
    total += c;
  }
  var start = total % slots.length;
  var order = [];
  for (var j = 0; j < slots.length; j++) order.push(slots[(start + j) % slots.length]);
  return { order: order, countsBySlot: countsBySlot };
}

// Record one attempted call against the daily cap. Called after a
// successful guardCheck, before the provider call.
async function guardCount(provider, env, check) {
  var kv = guardKv(env);
  await kv.put(check.countKey, String(check.count + 1));
}

// Record the tokens of one successful Groq call against its model's
// token key (Speedup S3), per key slot. Best-effort by design: a
// failed put only undercounts that key's token cap — it must never
// fail a run that already succeeded (the per-model request caps,
// whose puts are enforced in guardCount, are the primary guard).
async function guardRecordTokens(modelKey, env, usage, slot) {
  if (!usage || typeof usage.total !== 'number' || usage.total < 0) return;
  var kv = guardKv(env);
  if (!kv) return;
  var key = guardTokensKey(modelKey, utcDay(), slot);
  try {
    var total = await guardReadCount(kv, key);
    await kv.put(key, String(total + usage.total));
  } catch (e) { /* best-effort token accounting — see above */ }
}

async function guardStatus(env) {
  var kv = guardKv(env);
  if (!kv) return null;
  var day = utcDay();
  var providers = {};
  for (var i = 0; i < PROVIDERS.length; i++) {
    var p = PROVIDERS[i];
    var stopped = await kv.get('guard:stopped:' + p);
    if (p === 'groq') {
      // Speedup S3: per-model request counts/caps (RPD is per-model,
      // measured 2026-12-05) + per-model token caps (TPD is
      // 200,000/day per model per organization, Groq docs).
      // todayCount/cap stay the TOTALS across models, so older
      // callers (the site's guard panel) keep showing a truthful
      // total; the per-model breakdown rides in `models`. Provider
      // tokenCap is the TOTAL effective cap (200,000 x 3 models x
      // configured keys).
      // Multi-key rotation: each model also reports its keys
      // (todayCount/cap/todayTokens/tokenCap per key slot); the
      // model totals stay the SUMS across keys. With no key
      // configured the list falls back to slot 0, so the status
      // still shows the default budget a first key would get.
      var groqKeys = groqKeyList(env);
      if (!groqKeys.length) groqKeys = [{ slot: 0, key: '' }];
      var models = {};
      var totalCount = 0, totalCap = 0, totalTokens = 0;
      for (var m = 0; m < GROQ_MODEL_KEYS.length; m++) {
        var mk = GROQ_MODEL_KEYS[m];
        var mKeys = [];
        var mCount = 0, mCap = 0, mTokens = 0;
        for (var ki = 0; ki < groqKeys.length; ki++) {
          var mSlot = groqKeys[ki].slot;
          var kCount = await guardReadCount(kv, guardCountKey('groq', day, mk, mSlot));
          var kCap = await guardCapFor('groq', mk, kv, mSlot);
          var kTokens = await guardReadCount(kv, guardTokensKey(mk, day, mSlot));
          mKeys.push({ slot: mSlot, todayCount: kCount, cap: kCap, todayTokens: kTokens, tokenCap: GROQ_TOKEN_CAP_PER_MODEL });
          mCount += kCount;
          mCap += kCap;
          mTokens += kTokens;
        }
        models[mk] = { todayCount: mCount, cap: mCap, todayTokens: mTokens, keys: mKeys };
        totalCount += mCount;
        totalCap += mCap;
        totalTokens += mTokens;
      }
      // 'other' (an explicit unknown body.groqModel) has no cap
      // override and no place in the total until it is actually used;
      // when it is, its real usage still counts toward the totals
      // (summed across key slots, like the models above).
      var oCount = 0, oTokens = 0;
      for (var oi = 0; oi < groqKeys.length; oi++) {
        oCount += await guardReadCount(kv, guardCountKey('groq', day, 'other', groqKeys[oi].slot));
        oTokens += await guardReadCount(kv, guardTokensKey('other', day, groqKeys[oi].slot));
      }
      if (oCount > 0 || oTokens > 0) {
        models.other = { todayCount: oCount, cap: DAILY_CAPS.groq, todayTokens: oTokens, tokenCap: GROQ_TOKEN_CAP_PER_MODEL };
        totalCount += oCount;
        totalCap += DAILY_CAPS.groq;
        totalTokens += oTokens;
      }
      providers[p] = { stopped: stopped === '1', todayCount: totalCount, cap: totalCap, todayTokens: totalTokens, tokenCap: GROQ_TOKEN_CAP_PER_MODEL * GROQ_MODEL_KEYS.length * groqKeys.length, models: models };
    } else if (p === 'gemini') {
      // Multi-key rotation: per-key counts/caps; the totals stay
      // the SUMS across keys (same slot-0 fallback as Groq above).
      var gemKeys = envGeminiKeyList(env);
      if (!gemKeys.length) gemKeys = [{ slot: 0, key: '' }];
      var gKeys = [];
      var gCount = 0, gCap = 0;
      for (var gi = 0; gi < gemKeys.length; gi++) {
        var gSlot = gemKeys[gi].slot;
        var gkCount = await guardReadCount(kv, guardCountKey('gemini', day, null, gSlot));
        var gkCap = await guardCapFor('gemini', null, kv, gSlot);
        gKeys.push({ slot: gSlot, todayCount: gkCount, cap: gkCap });
        gCount += gkCount;
        gCap += gkCap;
      }
      providers[p] = { stopped: stopped === '1', todayCount: gCount, cap: gCap, keys: gKeys };
    } else {
      var count = await guardReadCount(kv, guardCountKey(p, day));
      var cap = await guardCapFor(p, null, kv);
      providers[p] = { stopped: stopped === '1', todayCount: count, cap: cap };
    }
  }
  return { kv: true, day: day, providers: providers };
}

/**
 * Batch runner — the pipeline over MANY questions, driven by a Worker
 * Cron Trigger so the browser tab never has to stay open for hours.
 *
 * WHY THIS SHAPE (free-tier facts, verified 2026-12-05 against
 * developers.cloudflare.com/workers/platform/limits/):
 * - Cron Triggers: 5/account on Workers Free; CPU 10 ms per cron
 *   invocation; wall duration 15 min per cron invocation; subrequests
 *   50/invocation; KV free 1,000 writes/day. Waiting on network
 *   (fetch, KV) does NOT count toward CPU time.
 * - A full 7-agent question pass inside ONE cron tick does NOT fit:
 *   7 model fetches + guard KV ops approach the 50-subrequest cap,
 *   and the JSON/state handling risks the 10 ms CPU budget — and a
 *   cron failure is never retried, so a big tick that dies loses work.
 * - ONE agent step per tick fits: ~10 subrequests (guard gets +
 *   count put + token put + 2 batch puts + 1 model fetch), ~2-4 ms
 *   CPU — a full 3-model Groq failover chain is ~30 subrequests,
 *   still under the 50 cap; with multi-key rotation (up to 20 keys)
 *   the worst case is 3 models x 20 keys x ~5 subrequests ≈ 300 —
 *   far OVER the cap, so a tick where every model fails on every key
 *   dies on the subrequest limit instead of pausing cleanly. That
 *   needs every key to fail at once; the common path (the first key
 *   answers) is unchanged at ~10 subrequests, and guard-blocked
 *   attempts are cheap (no model fetch). If the team ever configures
 *   many keys, bound the failover attempts per request. At the 1-minute
 *   cron cadence that is 60 steps/hour — far more than the day's
 *   budget allows anyway (the KV free tier caps the day at ~40
 *   questions/day ≈ 240 steps/day; the token budget allows ~180/day),
 *   so the cron pace is never the bottleneck; the KV cap is.
 * - The Worker has NO Firebase access by design (the site owns the
 *   bank). Agent decisions land in KV per-question state; the site
 *   syncs/applies them to the bank when an admin opens it (seconds,
 *   not hours). Progress is visible on the Agents page live via
 *   GET /batch/status. Results reach the bank record only at sync —
 *   that is the honest trade-off for staying free and server-side.
 *
 * KV SCHEMA (same "msk-review-guard" namespace — no new binding):
 * - batch:active = batchId of the batch the ticks advance, or absent.
 * - batch:<id> = batch record: {id, status, selection, qids,
 *   agentIds, provider, disabledAgents, pos:{qi,ai}, stats,
 *   stoppedReason, stoppedDay, createdAt, createdBy, finishedAt,
 *   report, reportStatus, reportAttempts, reportError} — the report
 *   fields are the Speedup S2 batch-end reporter: reportStatus is
 *   'pending' until the reporter runs once at batch end, then
 *   'done' / 'error' / 'skipped'; report holds the overall report.
 *   status: active | paused | paused-cap | paused-error | finished |
 *   stopped. Only one batch is active/paused at a time; create refuses
 *   with 409 BATCH_ACTIVE while one is resumable.
 * - batch:<id>:q:<qid> = question state: {qid, payload, decisions[],
 *   attempts{}, outcome, perQuestion}. payload is the question as the site sent it
 *   (qid/question/text/originalFile/sourceType/curriculumExcerpt?/
 *   curriculumCitation?/curriculumVersion). decisions are the sanitized
 *   runAgent responses, one per agent step, each with a stable id so
 *   the site can apply them exactly once. outcome is derived when the
 *   question's agent list finishes: {needsHuman, reason,
 *   solutionVerified, finishedAt}. perQuestion is the deterministic
 *   summary (Speedup S2), derived from the decisions when the
 *   question finishes; it is what the site applies to the bank
 *   record, and what the batch-end report is built from.
 *
 * TICK (one agent step per cron invocation, at-least-once):
 * 1. Read the active batch; non-active statuses exit (paused-cap
 *    auto-resumes when the UTC day changes).
 * 2. Read the current question state. If this agent step is already
 *    recorded, advance the position WITHOUT a model call (idempotent
 *    resume — a tick that died after the call but before the write
 *    never burns a second call).
 * 3. Build the agent input exactly like the site's runAgentOnCurrent
 *    (same fields, excerpt to the 3 excerpt agents only, missing
 *    excerpt recorded as missing, never invented). Speedup S2: the
 *    skeptic also gets the solver's recorded answer (solverAnswer)
 *    so it checks the proposed answer instead of re-solving blind;
 *    when there is none, solverAnswerMissing is sent instead.
 * 4. Call runAgent in-process (no HTTP, no token, no rate limit —
 *    one call a minute is far below it). The guard runs inside
 *    runAgent, so caps are the same single source of truth.
 * 5. Guard error (PROVIDER_STOPPED / DAILY_CAP_REACHED /
 *    GUARD_STORE_UNAVAILABLE) → pause the batch with the reason and
 *    stop the position exactly there; the next day's ticks resume
 *    from the same step. NO_API_KEY → paused-error (config, retrying
 *    every minute is pointless). MODEL_ERROR → count the attempt and
 *    retry next tick, up to 3 attempts; then record an 'error'
 *    decision and route the question to a human.
 * 6. Record the decision, advance the position, derive the outcome
 *    when the question finishes. The review gate is NOT enforced
 *    here: the tick never marks a question reported/done — those
 *    transitions happen only on the site at sync, through the same
 *    setPipeline/reviewGateAllows the single-question flow uses, and
 *    only after human approval. A question whose outcome is
 *    needs-human waits for a human; it is never auto-approved.
 *    Speedup S2: when a question finishes, the deterministic
 *    per-question summary is stored with it (no reporter call per
 *    question), and when the LAST question finishes the batch is
 *    NOT marked finished — the next tick runs the reporter ONCE
 *    for the whole batch (step 7) and only then finishes it.
 * 7. (Speedup S2) When every question is done, the reporter runs
 *    once on the compact batch summary (counts + the stored
 *    per-question entries) and writes the overall report; cap
 *    errors pause like a normal step, model errors retry up to 3
 *    times, then the report is 'error' and the batch finishes
 *    anyway — the per-question summaries are already stored.
 *
 * KV WRITE MATH (worst case, 40 questions/day): creation ~1 put per
 * question (<=500) + 2 batch puts + 1 guard-count put per model call
 * (5 model calls/question — the general-reviewer calls no model, and
 * the reporter runs once per batch instead of per question) + 1
 * token put per successful Groq call (Speedup S3).
 * 40 questions ≈ 40 + 200 x 3 + 40 x 2 + 1 + ~200 token puts ≈ 920
 * puts/day against the 1,000/day KV free cap. Under, but not by much:
 * the KV write cap — not the token budget — bounds the day (≈40
 * questions/day), and a put failure pauses the batch with a clear
 * error instead of losing decisions (the
 * idempotency check in step 2 is what makes that safe). Multi-key
 * rotation adds no KV writes — the round-robin start is derived
 * from the guard counts (reads), and each attempt still costs one
 * count put. If the team later outgrows KV, the store to change is
 * this module only — the tick and the endpoints do not know Firebase
 * exists.
 */
const BATCH_ACTIVE_KEY = 'batch:active';
const BATCH_MAX_QUESTIONS = 500;
const BATCH_MAX_ATTEMPTS = 3;
const BATCH_TICK_CRON = '* * * * *';
const BATCH_EXCERPT_AGENTS = ['solver', 'skeptic', 'source-reviewer'];
// Speedup S2: the reporter runs ONCE per batch, at batch end — the
// overall report is built from the compact per-question summaries,
// not from the full decision dumps (too big for one call). Above
// this many entries the report shows only the problem questions
// (needs-human / unverified / changed) plus the counts.
const BATCH_REPORT_MAX_ENTRIES = 120;
// Review fixes: the batch-end reporter reads the question records
// in stages (BATCH_REPORT_READ_PER_TICK per tick) instead of all in
// one tick — above ~40 questions the read-all loop blew the
// 50-subrequest cap and the batch hung active forever. A report
// phase that never finishes escalates after BATCH_REPORT_TIMEOUT_MS.
const BATCH_REPORT_READ_PER_TICK = 10;
const BATCH_REPORT_TIMEOUT_MS = 3600000; // 60 minutes

// Follow-up fixes (user review #2): /batch/status and /batch/sync
// used to read EVERY question record in one call — above ~48
// questions the 50-subrequest limit kills the call, so site sync
// fails. Both endpoints now page (offset/limit, default 40, max
// 40 — 1 batch-record get + 40 question gets = 41 subrequests,
// under the cap); the response carries total + hasMore so the site
// loops until it has them all.
const BATCH_PAGE_LIMIT = 40;
function batchPageParams(url) {
  var offset = parseInt(url.searchParams.get('offset') || '0', 10);
  if (isNaN(offset) || offset < 0) offset = 0;
  var limit = parseInt(url.searchParams.get('limit') || String(BATCH_PAGE_LIMIT), 10);
  if (isNaN(limit) || limit < 1) limit = BATCH_PAGE_LIMIT;
  if (limit > BATCH_PAGE_LIMIT) limit = BATCH_PAGE_LIMIT;
  return { offset: offset, limit: limit };
}

function batchKey(id) { return 'batch:' + id; }
function batchQuestionKey(id, qid) { return 'batch:' + id + ':q:' + qid; }
function batchNewId() { return 'b' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }

function batchValidateCreate(body) {
  var problems = [];
  if (!body || typeof body !== 'object') return ['body must be an object'];
  if (!Array.isArray(body.questions) || body.questions.length === 0) problems.push('questions must be a non-empty array');
  else if (body.questions.length > BATCH_MAX_QUESTIONS) problems.push('questions must be at most ' + BATCH_MAX_QUESTIONS);
  else {
    var seen = {};
    body.questions.forEach(function (q, i) {
      if (!q || typeof q !== 'object') { problems.push('questions[' + i + '] must be an object'); return; }
      if (typeof q.qid !== 'string' || !q.qid) problems.push('questions[' + i + '].qid must be a non-empty string');
      else if (seen[q.qid]) problems.push('duplicate qid: ' + q.qid);
      else seen[q.qid] = true;
      if (typeof q.question !== 'string' || !q.question) problems.push('questions[' + i + '].question must be a non-empty string');
      // `text` is optional now (Speedup S1): the extractor is the only
      // agent that reads it, and it never runs in a batch — a payload
      // without it is valid.
    });
  }
  if (!body.selection || typeof body.selection !== 'object' || typeof body.selection.rule !== 'string' || !body.selection.rule) problems.push('selection.rule must be a non-empty string');
  if (body.provider !== undefined && body.provider !== null && body.provider !== 'auto' && PROVIDERS.indexOf(body.provider) === -1) problems.push('provider must be auto or one of: ' + PROVIDERS.join(', '));
  if (body.disabledAgents !== undefined && body.disabledAgents !== null && !Array.isArray(body.disabledAgents)) problems.push('disabledAgents must be an array');
  return problems;
}

function batchQuestionSummary(qs) {
  if (!qs || typeof qs !== 'object') return null;
  var done = Array.isArray(qs.decisions) && qs.decisions.length > 0;
  return {
    qid: qs.qid,
    done: !!(qs.outcome),
    needsHuman: !!(qs.outcome && qs.outcome.needsHuman),
    stepsDone: Array.isArray(qs.decisions) ? qs.decisions.length : 0,
    lastAgent: Array.isArray(qs.decisions) && qs.decisions.length ? qs.decisions[qs.decisions.length - 1].agent : null,
    outcome: qs.outcome || null,
    // Speedup S2: the deterministic per-question summary, so the
    // site can apply it to the bank record at sync without a
    // reporter call per question.
    perQuestion: qs.perQuestion || null
  };
}

// The needs-human derivation. The general-reviewer always answers
// decision 'human' — it prepares a brief for Muse, it is not a
// verdict — so it is excluded: a question needs a human when any
// OTHER step came back 'human' (low confidence, unverified,
// skeptic break — see makeDecision, decision 12) or 'error'.
function batchQuestionOutcome(qs) {
  var needsHuman = false;
  var reason = '';
  var solutionVerified = null;
  (qs.decisions || []).forEach(function (d) {
    if (!d || typeof d !== 'object') return;
    if (d.agent === 'skeptic' && d.result && typeof d.result.solutionVerified === 'boolean') solutionVerified = d.result.solutionVerified;
    if (d.agent === 'general-reviewer') return;
    if (d.decision === 'human' || d.decision === 'error') {
      needsHuman = true;
      if (!reason) reason = (d.reason && String(d.reason)) || ('agent ' + d.agent + ' routed the question to a human');
    }
  });
  return { needsHuman: needsHuman, reason: reason, solutionVerified: solutionVerified, finishedAt: Date.now() };
}

// Speedup S2 — the deterministic per-question summary. The
// reporter's perQuestion fields are ALL derived from the recorded
// decisions (proposal §3): no model call is needed for them. The
// Worker stores the entry on the question record when the question
// finishes (the batch-end report is built from these entries, and
// the site applies them at sync); the site derives the same fields
// locally only as a fallback. Shape matches the reporter's
// perQuestion schema, so the stored entry is interchangeable with
// what the reporter would have written for this question.
function batchPerQuestionSummary(qs) {
  var byAgent = {};
  (qs.decisions || []).forEach(function (d) { if (d && d.agent) byAgent[d.agent] = d; });
  var entry = { qid: qs.qid };
  entry.status = (qs.outcome && qs.outcome.needsHuman) ? 'needs-human' : 'in-review';
  var cls = byAgent.classifier && byAgent.classifier.result;
  if (cls && typeof cls === 'object') {
    var cparts = [];
    if (typeof cls.limb === 'string' && cls.limb) cparts.push(cls.limb);
    if (typeof cls.chapter === 'string' && cls.chapter) cparts.push(cls.chapter);
    if (cparts.length) entry.classification = cparts.join(' — ');
  }
  var srcD = byAgent['source-reviewer'];
  var src = srcD && srcD.result;
  if (src && typeof src === 'object') {
    var sparts = [];
    if (typeof src.sourceType === 'string' && src.sourceType) sparts.push(src.sourceType);
    if (typeof src.originalFile === 'string' && src.originalFile) sparts.push(src.originalFile);
    if (sparts.length) entry.source = sparts.join(' — ');
  }
  var solD = byAgent.solver;
  var sol = solD && solD.result;
  var skp = byAgent.skeptic && byAgent.skeptic.result;
  // Review fixes: a mark means the agent AGREED (decision 'ok' AND
  // the result affirms it) — not merely that the agent ran. An
  // 'error' or 'human' decision must not show a green mark: a
  // source-reviewer that failed never verified the source, and a
  // solver routed to 'human' can still carry verification:
  // 'curriculum' in its result (low confidence, unverified answer).
  var verified = {
    source: !!(srcD && srcD.decision === 'ok' && src && src.verified && src.verified.source === true),
    duplicate: !!(srcD && srcD.decision === 'ok' && src && src.verified && src.verified.duplicate === true),
    curriculum: !!(solD && solD.decision === 'ok' && sol && sol.verification === 'curriculum'),
    wording: !!(solD && solD.decision === 'ok')
  };
  // Options completeness comes from the payload's option count (the
  // site sends it with every question); when it is missing the flag
  // is left out rather than guessed.
  if (qs.payload && typeof qs.payload.optionCount === 'number') verified.options = qs.payload.optionCount >= 4;
  entry.verified = verified;
  var solD = byAgent.solver;
  var skpD = byAgent.skeptic;
  // Follow-up fixes (user review #2): solutionConfirmed needs the
  // skeptic to have ACTUALLY checked the solution — a missing,
  // errored, or 'human'-routed skeptic never confirms it, even when
  // the solver says verified. Same decision-gating as the verified
  // marks above (PR #51 fixed the marks but missed this field, and
  // it feeds the report counters).
  entry.solutionConfirmed = !!(solD && solD.decision === 'ok' && sol && sol.verified === true && skpD && skpD.decision === 'ok' && !(skp && skp.solutionVerified === false));
  if (sol && Array.isArray(sol.changes) && sol.changes.length) entry.changes = sol.changes;
  entry.finalStatus = entry.status;
  return entry;
}

// Follow-up fixes (user review #2): stage a finished question's
// per-question summary into the report fields AS it finishes, so
// the report phase does not have to re-read every question record
// at the end (at 500 questions the staged reads alone cost ~50
// ticks). Deduped by qid — an idempotent retry never stages twice.
// Batches finished before this change (or a question whose record
// put failed after its rec put) have no staged entry; the report
// phase below fills those gaps by reading them.
function stageReportEntry(rec, qs) {
  if (!qs || !qs.perQuestion) return;
  if (!Array.isArray(rec.reportEntries)) rec.reportEntries = [];
  if (typeof rec.reportErrorDecisions !== 'number') rec.reportErrorDecisions = 0;
  var already = rec.reportEntries.some(function (e) { return e && e.qid === qs.qid; });
  if (already) return;
  rec.reportEntries.push(qs.perQuestion);
  (qs.decisions || []).forEach(function (d) { if (d && d.decision === 'error') rec.reportErrorDecisions++; });
}

// Speedup S2 — the compact batch summary the reporter writes the
// overall report from: counts + the stored per-question entries.
// Above BATCH_REPORT_MAX_ENTRIES only the problem questions are
// listed (needs-human / unverified / changed); the counts still
// cover the whole batch, and `truncated` says so. The entries form
// (per-question summaries + the error-decision count) is shared by
// the records form below and by the staged reads of the review-fix
// reporter, so both build the same input.
function batchReportInputFromEntries(rec, entries, errorDecisions, total) {
  var counts = { total: total, needsHuman: 0, solutionConfirmed: 0, withChanges: 0, errorDecisions: errorDecisions };
  entries.forEach(function (e) {
    if (e.finalStatus === 'needs-human') counts.needsHuman++;
    if (e.solutionConfirmed === true) counts.solutionConfirmed++;
    if (Array.isArray(e.changes) && e.changes.length) counts.withChanges++;
  });
  var truncated = false;
  var shown = entries;
  if (entries.length > BATCH_REPORT_MAX_ENTRIES) {
    truncated = true;
    shown = entries.filter(function (e) {
      return e.finalStatus === 'needs-human' || e.solutionConfirmed !== true || (Array.isArray(e.changes) && e.changes.length);
    });
  }
  return {
    batchId: rec.id,
    selection: rec.selection || null,
    curriculumVersion: rec.curriculumVersion || CURRICULUM_VERSION,
    counts: counts,
    truncated: truncated,
    questions: shown,
    stats: rec.stats || null
  };
}

function batchReportInput(rec, records) {
  var entries = [];
  var errorDecisions = 0;
  records.forEach(function (qs) {
    if (!qs || typeof qs !== 'object') return;
    var e = qs.perQuestion || null;
    if (e) entries.push(e);
    (qs.decisions || []).forEach(function (d) { if (d && d.decision === 'error') errorDecisions++; });
  });
  return batchReportInputFromEntries(rec, entries, errorDecisions, records.length);
}

// Build one agent's input exactly like the site's runAgentOnCurrent:
// same fields, the stored excerpt to the 3 excerpt agents only, a
// missing excerpt recorded as missing — never invented. Speedup S1:
// no `text` — the question is sent once (in `question`); the
// extractor is the only agent that reads input.text, and it never
// runs in a batch.
function batchAgentInput(qs, agentId) {
  var p = qs.payload || {};
  var input = {
    qid: p.qid,
    question: p.question,
    originalFile: p.originalFile || 'unknown',
    sourceType: p.sourceType || 'unknown',
    curriculumVersion: p.curriculumVersion || CURRICULUM_VERSION
  };
  if (BATCH_EXCERPT_AGENTS.indexOf(agentId) !== -1) {
    if (p.curriculumExcerpt) {
      input.curriculumExcerpt = p.curriculumExcerpt;
      if (p.curriculumCitation) input.curriculumCitation = p.curriculumCitation;
    } else {
      input.curriculumExcerptMissing = true;
    }
  }
  // Speedup S2: the skeptic checks the solver's proposed answer —
  // the solver ran at stage 4, so its recorded decision is in
  // qs.decisions by the time the skeptic tick runs. The skeptic
  // prompt JSON-stringifies the whole input, so the field reaches
  // the model; no prompt wording changes. When there is no solver
  // answer to check (solver disabled or errored), the missing flag
  // is sent instead — never invented.
  if (agentId === 'skeptic') {
    var solverD = null;
    (qs.decisions || []).forEach(function (d) { if (d && d.agent === 'solver') solverD = d; });
    if (solverD && solverD.result && typeof solverD.result === 'object') {
      input.solverAnswer = {
        answer: typeof solverD.result.answer === 'string' ? solverD.result.answer : null,
        reason: typeof solverD.result.reason === 'string' ? solverD.result.reason : '',
        verified: typeof solverD.result.verified === 'boolean' ? solverD.result.verified : null,
        verification: typeof solverD.result.verification === 'string' ? solverD.result.verification : null,
        curriculumRef: typeof solverD.result.curriculumRef === 'string' ? solverD.result.curriculumRef : null
      };
    } else {
      input.solverAnswerMissing = true;
    }
  }
  return input;
}

function batchIsResumable(status) {
  return status === 'active' || status === 'paused' || status === 'paused-cap' || status === 'paused-error';
}

async function batchGetActive(env) {
  var kv = guardKv(env);
  if (!kv) return null;
  var id = await kv.get(BATCH_ACTIVE_KEY);
  if (!id) return null;
  var raw = await kv.get(batchKey(id));
  if (!raw) return null;
  try { return JSON.parse(raw); } catch (e) { return null; }
}

async function batchPutRecord(env, rec) {
  var kv = guardKv(env);
  await kv.put(batchKey(rec.id), JSON.stringify(rec));
}

// One cron tick = ONE agent step. See the module comment for the full
// design; the short version: read position, skip already-recorded
// steps, run one agent in-process, record, advance. Never throws:
// a failed tick is a lost minute, not a lost batch — the next tick
// picks up the same pending step.
async function batchTick(env) {
  var kv = guardKv(env);
  if (!kv) return { ok: false, error: 'GUARD_STORE_UNAVAILABLE' };
  var rec;
  try { rec = await batchGetActive(env); } catch (e) { return { ok: false, error: 'BATCH_READ_FAILED' }; }
  if (!rec) return { ok: true, noop: true, reason: 'no active batch' };
  if (rec.status === 'paused-cap' && rec.stoppedDay && rec.stoppedDay !== utcDay()) {
    rec.status = 'active';
    rec.stoppedReason = null;
    rec.stoppedDay = null;
    // Follow-up fixes (user review #2): the 60-minute report
    // timeout is wall-clock — reset it on resume, or a batch
    // paused by the cap and resumed the next day ends with
    // 'error' instead of a report. The staged entries are valid
    // progress and stay; only the clock restarts.
    rec.reportStartedAt = null;
    try { await batchPutRecord(env, rec); } catch (e) { return { ok: false, error: 'BATCH_WRITE_FAILED' }; }
  }
  if (rec.status !== 'active') return { ok: true, noop: true, reason: 'batch ' + rec.status };
  var pos = rec.pos || { qi: 0, ai: 0 };
  if (pos.qi >= rec.qids.length) {
    // Speedup S2: all questions are done — the reporter runs ONCE
    // for the whole batch before it is marked finished. A terminal
    // report state means the report already ran (or failed finally).
    if (rec.reportStatus === 'done' || rec.reportStatus === 'error' || rec.reportStatus === 'skipped') {
      if (rec.status !== 'finished') {
        rec.status = 'finished';
        rec.finishedAt = rec.finishedAt || Date.now();
        try { await batchPutRecord(env, rec); } catch (e) { return { ok: false, error: 'BATCH_WRITE_FAILED' }; }
      }
      return { ok: true, finished: true };
    }
    return batchTickRunReport(env, rec);
  }
  var qid = rec.qids[pos.qi];
  var agentId = rec.agentIds[pos.ai];
  if (!qid || !agentId) return { ok: false, error: 'BATCH_POSITION_INVALID' };
  var agent = findAgent(agentId);
  if (!agent) return { ok: false, error: 'BATCH_AGENT_UNKNOWN', agent: agentId };
  var qsRaw;
  try { qsRaw = await kv.get(batchQuestionKey(rec.id, qid)); } catch (e) { return { ok: false, error: 'BATCH_READ_FAILED' }; }
  if (!qsRaw) return { ok: false, error: 'BATCH_QUESTION_MISSING', qid: qid };
  var qs;
  try { qs = JSON.parse(qsRaw); } catch (e) { return { ok: false, error: 'BATCH_QUESTION_CORRUPT', qid: qid }; }
  qs.decisions = Array.isArray(qs.decisions) ? qs.decisions : [];
  qs.attempts = (qs.attempts && typeof qs.attempts === 'object') ? qs.attempts : {};
  // Idempotent resume: this step is already recorded — advance the
  // position without a model call.
  var already = qs.decisions.some(function (d) { return d && d.agent === agentId; });
  if (already) {
    advanceBatchPos(rec);
    try { await batchPutRecord(env, rec); } catch (e) { return { ok: false, error: 'BATCH_WRITE_FAILED' }; }
    return { ok: true, skipped: true, qid: qid, agent: agentId };
  }
  // Speedup S1: the extractor runs at PDF import, never per question.
  // Batches created before this change may still list it — skip the
  // step without a model call and without recording a decision.
  if (agentId === 'extractor') {
    advanceBatchPos(rec);
    try { await batchPutRecord(env, rec); } catch (e) { return { ok: false, error: 'BATCH_WRITE_FAILED' }; }
    return { ok: true, skipped: true, qid: qid, agent: agentId, reason: 'extractor skipped in per-question pipeline' };
  }
  // Speedup S2: the reporter runs once per batch, at batch end —
  // never per question. Batches created before this change may
  // still list it: skip the step without a model call and without
  // recording a decision. If it was the question's last step, the
  // outcome and the deterministic per-question summary still get
  // recorded (the question is done; only the reporter's step was
  // skipped).
  if (agentId === 'reporter') {
    var repWasLast = (pos.ai + 1) >= rec.agentIds.length;
    if (repWasLast) {
      qs.outcome = batchQuestionOutcome(qs);
      qs.perQuestion = batchPerQuestionSummary(qs);
      // Follow-up fixes: stage the summary now — the report phase
      // must not re-read this question later.
      stageReportEntry(rec, qs);
      rec.stats = rec.stats || { stepsDone: 0, callsMade: 0, tokensUsed: 0, questionsDone: 0, questionsNeedsHuman: 0 };
      rec.stats.questionsDone++;
      if (qs.outcome.needsHuman) rec.stats.questionsNeedsHuman++;
      try { await kv.put(batchQuestionKey(rec.id, qid), JSON.stringify(qs)); } catch (e) { return { ok: false, error: 'BATCH_WRITE_FAILED' }; }
    }
    advanceBatchPos(rec);
    try { await batchPutRecord(env, rec); } catch (e) { return { ok: false, error: 'BATCH_WRITE_FAILED' }; }
    return { ok: true, skipped: true, qid: qid, agent: agentId, reason: 'reporter runs once per batch, not per question' };
  }
  var body = { input: batchAgentInput(qs, agentId), disabledAgents: rec.disabledAgents || [] };
  if (rec.provider && rec.provider !== 'auto') body.provider = rec.provider;
  var out;
  try {
    var res = await runAgent(agent, body, env, null);
    out = await res.json();
  } catch (e) {
    return batchTickRecordAttempt(env, rec, qs, agentId, 'runAgent threw: ' + (e && e.message ? e.message : String(e)));
  }
  if (out && out.error) {
    if (out.error === 'PROVIDER_STOPPED' || out.error === 'DAILY_CAP_REACHED') {
      rec.status = 'paused-cap';
      rec.stoppedReason = out.detail || out.error;
      rec.stoppedDay = utcDay();
      try { await batchPutRecord(env, rec); } catch (e) { return { ok: false, error: 'BATCH_WRITE_FAILED' }; }
      return { ok: true, paused: true, reason: out.error, qid: qid, agent: agentId };
    }
    if (out.error === 'GUARD_STORE_UNAVAILABLE' || out.error === 'NO_API_KEY') {
      rec.status = 'paused-error';
      rec.stoppedReason = out.detail || out.error;
      rec.stoppedDay = utcDay();
      try { await batchPutRecord(env, rec); } catch (e) { return { ok: false, error: 'BATCH_WRITE_FAILED' }; }
      return { ok: true, paused: true, reason: out.error, qid: qid, agent: agentId };
    }
    return batchTickRecordAttempt(env, rec, qs, agentId, (out.error || 'MODEL_ERROR') + ': ' + (out.detail || ''));
  }
  var decision = {
    id: 'b-' + rec.id + '-' + qid + '-' + agentId,
    agent: agentId,
    stage: agent.stage,
    decision: out.decision || 'ok',
    confidence: typeof out.confidence === 'number' ? out.confidence : 0,
    reason: out.reason || '',
    result: (out.result && typeof out.result === 'object') ? out.result : null,
    provider: out.provider || null,
    model: out.model || null,
    keySlot: (typeof out.keySlot === 'number' ? out.keySlot : null),
    serverMs: typeof out.serverMs === 'number' ? out.serverMs : null,
    usage: (out.usage && typeof out.usage === 'object') ? out.usage : null,
    rateLimit: (out.rateLimit && typeof out.rateLimit === 'object') ? out.rateLimit : null,
    curriculumVersion: out.curriculumVersion || rec.curriculumVersion || CURRICULUM_VERSION,
    curriculumExcerptUsed: false,
    ts: Date.now()
  };
  qs.decisions.push(decision);
  rec.stats = rec.stats || { stepsDone: 0, callsMade: 0, tokensUsed: 0, questionsDone: 0, questionsNeedsHuman: 0 };
  rec.stats.stepsDone++;
  if (out.model) rec.stats.callsMade++;
  if (out.usage && typeof out.usage.total === 'number') rec.stats.tokensUsed += out.usage.total;
  var questionDone = (pos.ai + 1) >= rec.agentIds.length;
  if (questionDone) {
    qs.outcome = batchQuestionOutcome(qs);
    // Speedup S2: the per-question summary is derived from the
    // recorded decisions and stored on the question record — the
    // reporter is no longer run per question to produce it.
    qs.perQuestion = batchPerQuestionSummary(qs);
    // Follow-up fixes: stage the summary now — the report phase
    // must not re-read this question later.
    stageReportEntry(rec, qs);
    rec.stats.questionsDone++;
    if (qs.outcome.needsHuman) rec.stats.questionsNeedsHuman++;
  }
  advanceBatchPos(rec);
  // Speedup S2: the batch is NOT finished when the last question
  // ends — the reporter still has to run once (next tick), so the
  // status stays 'active' and the tick reaches the report step.
  try {
    await kv.put(batchQuestionKey(rec.id, qid), JSON.stringify(qs));
    await batchPutRecord(env, rec);
  } catch (e) {
    // The decision may or may not be durable; the idempotency check
    // at the top of the next tick makes a retry safe (no second model
    // call for an already-recorded step). Pause so an admin sees it.
    try {
      rec.status = 'paused-error';
      rec.stoppedReason = 'KV write failed while recording ' + agentId + ' on ' + qid + ': ' + (e && e.message ? e.message : String(e));
      await batchPutRecord(env, rec);
    } catch (e2) { /* nothing left to persist to */ }
    return { ok: false, error: 'BATCH_WRITE_FAILED', qid: qid, agent: agentId };
  }
  return { ok: true, qid: qid, agent: agentId, decision: decision.decision, questionDone: questionDone };
}

function advanceBatchPos(rec) {
  var pos = rec.pos || { qi: 0, ai: 0 };
  pos.ai++;
  if (pos.ai >= rec.agentIds.length) { pos.ai = 0; pos.qi++; }
  rec.pos = pos;
}

// A model error is transient: count the attempt, retry on a later
// tick, up to BATCH_MAX_ATTEMPTS. After that the step is recorded as
// an 'error' decision and the question routes to a human at sync.
async function batchTickRecordAttempt(env, rec, qs, agentId, detail) {
  var kv = guardKv(env);
  qs.attempts = (qs.attempts && typeof qs.attempts === 'object') ? qs.attempts : {};
  qs.attempts[agentId] = (qs.attempts[agentId] || 0) + 1;
  var tries = qs.attempts[agentId];
  if (tries < BATCH_MAX_ATTEMPTS) {
    try { await kv.put(batchQuestionKey(rec.id, qs.qid), JSON.stringify(qs)); } catch (e) { return { ok: false, error: 'BATCH_WRITE_FAILED' }; }
    return { ok: true, retried: true, qid: qs.qid, agent: agentId, attempts: tries, detail: detail };
  }
  qs.decisions = Array.isArray(qs.decisions) ? qs.decisions : [];
  qs.decisions.push({
    id: 'b-' + rec.id + '-' + qs.qid + '-' + agentId,
    agent: agentId,
    stage: (findAgent(agentId) || {}).stage || null,
    decision: 'error',
    confidence: 0,
    // Follow-up fixes: the detail can be a long model error — cap
    // the stored reason at 40 words like every other reason.
    reason: capReason('Agent failed ' + tries + ' times, last: ' + detail + ' — routed to a human.'),
    result: null,
    provider: null,
    model: null,
    keySlot: null,
    serverMs: null,
    usage: null,
    rateLimit: null,
    curriculumVersion: rec.curriculumVersion || CURRICULUM_VERSION,
    curriculumExcerptUsed: false,
    ts: Date.now()
  });
  rec.stats = rec.stats || { stepsDone: 0, callsMade: 0, tokensUsed: 0, questionsDone: 0, questionsNeedsHuman: 0 };
  rec.stats.stepsDone++;
  var questionDone = (rec.pos.ai + 1) >= rec.agentIds.length;
  if (questionDone) {
    qs.outcome = batchQuestionOutcome(qs);
    // Speedup S2: same deterministic summary as the success path.
    qs.perQuestion = batchPerQuestionSummary(qs);
    // Follow-up fixes: stage the summary now — the report phase
    // must not re-read this question later.
    stageReportEntry(rec, qs);
    rec.stats.questionsDone++;
    if (qs.outcome.needsHuman) rec.stats.questionsNeedsHuman++;
  }
  advanceBatchPos(rec);
  // Speedup S2: the batch is NOT finished when the last question
  // ends — the reporter still has to run once (next tick).
  try {
    await kv.put(batchQuestionKey(rec.id, qs.qid), JSON.stringify(qs));
    await batchPutRecord(env, rec);
  } catch (e) {
    return { ok: false, error: 'BATCH_WRITE_FAILED' };
  }
  return { ok: true, qid: qs.qid, agent: agentId, decision: 'error', attempts: tries, questionDone: questionDone };
}

// Speedup S2 — the batch-end reporter. Runs once, when every
// question is done, and writes the overall report. It is the only
// reporter call in a batch: the per-question summaries it draws on
// were already derived and stored by batchPerQuestionSummary, so
// its input is the compact counts + entries from
// batchReportInputFromEntries (never the full decision dumps). A cap
// error pauses the batch like a normal step; model errors retry up
// to 3 times, then the report is 'error' and the batch finishes
// anyway — the per-question summaries are already stored.
//
// Review fixes: the reads are STAGED — at most
// BATCH_REPORT_READ_PER_TICK question records per tick (~12
// subrequests, well under the 50 cap), staged into
// reportEntries/reportErrorDecisions on the record. The old
// read-all-in-one-tick loop blew the cap above ~40 questions and
// the batch hung active forever, because a read failure returned
// without touching the record. A read failure now escalates through
// batchTickReportFailed (3 attempts, then 'error'), and a report
// phase that never finishes escalates on the wall-clock timeout.
// Follow-up fixes: entries are staged at question finish
// (stageReportEntry), so the read phase only fills gaps (old
// batches); a fresh batch costs one tick and zero reads here.
async function batchTickRunReport(env, rec) {
  var kv = guardKv(env);
  if (!kv) return { ok: false, error: 'GUARD_STORE_UNAVAILABLE' };
  if (rec.disabledAgents && rec.disabledAgents.indexOf('reporter') !== -1) {
    rec.reportStatus = 'skipped';
    rec.status = 'finished';
    rec.finishedAt = rec.finishedAt || Date.now();
    try { await batchPutRecord(env, rec); } catch (e) { return { ok: false, error: 'BATCH_WRITE_FAILED' }; }
    return { ok: true, finished: true, reportSkipped: true };
  }
  // Defensive defaults for batches created before the staged reads.
  if (typeof rec.reportReadOffset !== 'number') rec.reportReadOffset = 0;
  if (!Array.isArray(rec.reportEntries)) rec.reportEntries = [];
  if (typeof rec.reportErrorDecisions !== 'number') rec.reportErrorDecisions = 0;
  if (rec.reportStartedAt === null || rec.reportStartedAt === undefined) rec.reportStartedAt = Date.now();
  // Wall-clock timeout: a report phase that never finishes (a KV
  // that keeps failing, a stuck read) must not hold the batch
  // active forever — finish it with 'error' and say why.
  if (rec.reportStatus === 'pending' && Date.now() - rec.reportStartedAt > BATCH_REPORT_TIMEOUT_MS) {
    return batchTickReportFailed(env, rec, 'report timed out after ' + Math.round(BATCH_REPORT_TIMEOUT_MS / 60000) + ' minutes without finishing the read phase', true);
  }
  if (rec.reportReadOffset < rec.qids.length) {
    // Follow-up fixes (user review #2): most entries are already
    // staged (stageReportEntry, at question finish) — read only the
    // gaps (old batches, or a question whose record put failed
    // after its rec put). Staged qids are skipped without a read,
    // but the offset still advances past them, so a fully staged
    // batch costs one tick and zero reads here.
    var staged = {};
    rec.reportEntries.forEach(function (e) { if (e && e.qid) staged[e.qid] = true; });
    var reads = 0;
    var i = rec.reportReadOffset;
    while (i < rec.qids.length && reads < BATCH_REPORT_READ_PER_TICK) {
      var qid = rec.qids[i];
      i++;
      if (staged[qid]) continue;
      var raw;
      try { raw = await kv.get(batchQuestionKey(rec.id, qid)); } catch (e) { return batchTickReportFailed(env, rec, 'report read failed at ' + qid + ': ' + (e && e.message ? e.message : String(e))); }
      if (!raw) return batchTickReportFailed(env, rec, 'report read failed: question record missing for ' + qid);
      var qs;
      try { qs = JSON.parse(raw); } catch (e) { return batchTickReportFailed(env, rec, 'report read failed: question record corrupt for ' + qid); }
      if (qs && qs.perQuestion) rec.reportEntries.push(qs.perQuestion);
      (qs && qs.decisions || []).forEach(function (d) { if (d && d.decision === 'error') rec.reportErrorDecisions++; });
      reads++;
    }
    rec.reportReadOffset = i;
    try { await batchPutRecord(env, rec); } catch (e) { return { ok: false, error: 'BATCH_WRITE_FAILED' }; }
    // Still more to read: stop here (the next tick continues). But
    // when this read completed the set, the reporter runs in THIS
    // tick — a ≤10-record read + one model call is ~12 subrequests,
    // well under the 50 cap, and it keeps the old one-tick behavior
    // for small batches (the read tick is only extra for large ones).
    if (rec.reportReadOffset < rec.qids.length) return { ok: true, reportReading: true, readOffset: rec.reportReadOffset, total: rec.qids.length };
  }
  var detail = { input: batchReportInputFromEntries(rec, rec.reportEntries, rec.reportErrorDecisions, rec.qids.length), disabledAgents: rec.disabledAgents || [] };
  if (rec.provider && rec.provider !== 'auto') detail.provider = rec.provider;
  return batchTickReportAttempt(env, rec, detail);
}

async function batchTickReportAttempt(env, rec, detail) {
  var agent = findAgent('reporter');
  var out;
  try {
    var res = await runAgent(agent, detail, env, null);
    out = await res.json();
  } catch (e) {
    return batchTickReportFailed(env, rec, 'runAgent threw: ' + (e && e.message ? e.message : String(e)));
  }
  if (out && out.error) {
    if (out.error === 'PROVIDER_STOPPED' || out.error === 'DAILY_CAP_REACHED') {
      rec.status = 'paused-cap';
      rec.stoppedReason = out.detail || out.error;
      rec.stoppedDay = utcDay();
      try { await batchPutRecord(env, rec); } catch (e) { return { ok: false, error: 'BATCH_WRITE_FAILED' }; }
      return { ok: true, paused: true, reason: out.error };
    }
    if (out.error === 'GUARD_STORE_UNAVAILABLE' || out.error === 'NO_API_KEY') {
      rec.status = 'paused-error';
      rec.stoppedReason = out.detail || out.error;
      rec.stoppedDay = utcDay();
      try { await batchPutRecord(env, rec); } catch (e) { return { ok: false, error: 'BATCH_WRITE_FAILED' }; }
      return { ok: true, paused: true, reason: out.error };
    }
    return batchTickReportFailed(env, rec, out.error + (out.detail ? ': ' + out.detail : ''));
  }
  var reportText = out && out.result && typeof out.result.report === 'string' ? out.result.report : null;
  if (!reportText) return batchTickReportFailed(env, rec, 'reporter returned no report');
  rec.report = {
    report: reportText,
    perQuestion: Array.isArray(out.result.perQuestion) ? out.result.perQuestion : [],
    provider: out.provider || null,
    model: out.model || null,
    keySlot: (typeof out.keySlot === 'number' ? out.keySlot : null),
    serverMs: typeof out.serverMs === 'number' ? out.serverMs : null,
    usage: out.usage || null,
    ts: Date.now()
  };
  rec.reportStatus = 'done';
  rec.reportError = null;
  rec.status = 'finished';
  rec.finishedAt = Date.now();
  try { await batchPutRecord(env, rec); } catch (e) { return { ok: false, error: 'BATCH_WRITE_FAILED' }; }
  return { ok: true, finished: true, reportDone: true };
}

async function batchTickReportFailed(env, rec, message, finishNow) {
  rec.reportAttempts = (rec.reportAttempts || 0) + 1;
  rec.reportError = message;
  if (finishNow || rec.reportAttempts >= BATCH_MAX_ATTEMPTS) {
    // The report is lost, but the per-question summaries are
    // already stored — finish the batch anyway, with the error
    // recorded so the site can say so.
    rec.reportStatus = 'error';
    rec.status = 'finished';
    rec.finishedAt = Date.now();
  }
  try { await batchPutRecord(env, rec); } catch (e) { return { ok: false, error: 'BATCH_WRITE_FAILED' }; }
  return { ok: true, qid: null, agent: 'reporter', decision: 'error', attempts: rec.reportAttempts, reportFailed: true };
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

/**
 * Groq call with the S3 split routing + in-Groq failover. The model
 * chain comes from groqModelChain (agent + excerpt presence). Each
 * model attempt gets its own per-model guard check + count (each
 * attempt is a real Groq request against that model's 1,000/day
 * budget) and records its tokens after success; a failed model falls
 * through to the next one in the chain. Multi-key rotation: inside
 * each model, the keys are tried in round-robin order (rotationOrder)
 * — a key that is rate-limited (429) or over its per-model token
 * cap is skipped and the next key is tried in the same request, so
 * one exhausted key never blocks the step while another key still
 * has budget. Returns {ok:true, call, keySlot, failedAttempts} on
 * success, or {ok:false, error, detail, failedAttempts} when every
 * model failed on every key. The failure aggregate is the first
 * GUARD error in the chain when any model was guard-blocked (the
 * batch pauses on it and resumes tomorrow — the caps are the
 * binding failure), otherwise a MODEL_ERROR listing every model's
 * failure (transient — the batch retries, then routes to a human).
 * Failed attempts carry keySlot so the trace shows which key was
 * tried; the token cap is per model per key (200,000/day each), so
 * a capped model/key fails over to the next model or key instead
 * of stopping the chain.
 */
async function callGroqChain(prompt, keys, env, agentId, input) {
  var chain = groqModelChain(agentId, input);
  var failed = [];
  var ctx = {}; // memoizes each (slot, model) token bucket across the chain
  var keyList = Array.isArray(keys.groq) ? keys.groq : (keys.groq ? [{ slot: 0, key: keys.groq }] : []);
  for (var i = 0; i < chain.length; i++) {
    var model = chain[i];
    var key = groqModelKey(model);
    var rot = await rotationOrder('groq', key, env, keyList);
    for (var s = 0; s < rot.order.length; s++) {
      var slot = rot.order[s];
      var entry = null;
      for (var e = 0; e < keyList.length; e++) { if (keyList[e].slot === slot) { entry = keyList[e]; break; } }
      if (!entry) continue;
      var known = (rot.countsBySlot && typeof rot.countsBySlot[slot] === 'number') ? rot.countsBySlot[slot] : null;
      var g = await guardCheck('groq', env, key, ctx, slot, known);
      if (!g.ok) {
        failed.push({ provider: 'groq', model: model, keySlot: slot, ok: false, error: g.error, detail: g.detail });
        continue;
      }
      await guardCount('groq', env, g);
      try {
        var call = await callProvider('groq', prompt, entry.key, { groqModel: model });
        await guardRecordTokens(key, env, call.usage, slot);
        return { ok: true, call: call, keySlot: slot, failedAttempts: failed };
      } catch (err) {
        failed.push({ provider: 'groq', model: model, keySlot: slot, ok: false, error: 'MODEL_ERROR', detail: String((err && err.message) || err).slice(0, 500) });
      }
    }
  }
  var guardFail = null;
  for (var j = 0; j < failed.length; j++) {
    if (failed[j].error === 'PROVIDER_STOPPED' || failed[j].error === 'DAILY_CAP_REACHED' || failed[j].error === 'GUARD_STORE_UNAVAILABLE') { guardFail = failed[j]; break; }
  }
  if (guardFail) return { ok: false, error: guardFail.error, detail: guardFail.detail, failedAttempts: failed };
  return { ok: false, error: 'MODEL_ERROR', detail: failed.map(function (f) { return f.model + ' key ' + (f.keySlot + 1) + ': ' + (f.detail || f.error); }).join(' | '), failedAttempts: failed };
}

/**
 * Gemini call with multi-key rotation (no model chain — Gemini has
 * one model + a lite fallback inside callGemini). The keys are tried
 * in round-robin order (rotationOrder); a key that answers 429
 * (quota) or is over its per-key daily cap (20/day) is skipped and
 * the next key is tried in the same request. Returns {ok:true, call,
 * keySlot, failedAttempts} or {ok:false, error, detail,
 * failedAttempts} — same aggregate rule as the Groq chain (a guard
 * error wins over a model error, so the batch pauses on caps
 * instead of retrying a dead key).
 */
async function callGeminiChain(prompt, keyList, env) {
  var failed = [];
  var list = Array.isArray(keyList) ? keyList : (keyList ? [{ slot: 0, key: keyList }] : []);
  var rot = await rotationOrder('gemini', null, env, list);
  for (var s = 0; s < rot.order.length; s++) {
    var slot = rot.order[s];
    var entry = null;
    for (var e = 0; e < list.length; e++) { if (list[e].slot === slot) { entry = list[e]; break; } }
    if (!entry) continue;
    var known = (rot.countsBySlot && typeof rot.countsBySlot[slot] === 'number') ? rot.countsBySlot[slot] : null;
    var g = await guardCheck('gemini', env, null, null, slot, known);
    if (!g.ok) {
      failed.push({ provider: 'gemini', keySlot: slot, ok: false, error: g.error, detail: g.detail });
      continue;
    }
    await guardCount('gemini', env, g);
    try {
      var call = await callProvider('gemini', prompt, entry.key);
      return { ok: true, call: call, keySlot: slot, failedAttempts: failed };
    } catch (err) {
      failed.push({ provider: 'gemini', keySlot: slot, ok: false, error: 'MODEL_ERROR', detail: String((err && err.message) || err).slice(0, 500) });
    }
  }
  var guardFail = null;
  for (var j = 0; j < failed.length; j++) {
    if (failed[j].error === 'PROVIDER_STOPPED' || failed[j].error === 'DAILY_CAP_REACHED' || failed[j].error === 'GUARD_STORE_UNAVAILABLE') { guardFail = failed[j]; break; }
  }
  if (guardFail) return { ok: false, error: guardFail.error, detail: guardFail.detail, failedAttempts: failed };
  return { ok: false, error: 'MODEL_ERROR', detail: failed.map(function (f) { return 'key ' + (f.keySlot + 1) + ': ' + (f.detail || f.error); }).join(' | '), failedAttempts: failed };
}

async function callProvider(provider, prompt, apiKey, opts) {
  if (provider === 'gemini') {
    if (!apiKey) throw new Error('NO_GEMINI_KEY: no Gemini API key was supplied (body apiKey, x-gemini-key header, or GEMINI_API_KEY secret).');
    var g = await callGemini(apiKey, prompt);
    return { text: g.text, provider: 'gemini', model: g.model, usage: g.usage, rateLimit: null };
  }
  if (provider === 'groq') {
    if (!apiKey) throw new Error('NO_GROQ_KEY: the GROQ_API_KEY Worker secret is not set.');
    var groqModel = (opts && opts.groqModel) || GROQ_MODEL;
    var gr = await callOpenAICompatible(GROQ_API_BASE, apiKey, groqModel, prompt, 'Groq');
    return { text: gr.text, provider: 'groq', model: gr.model, usage: gr.usage, rateLimit: gr.rateLimit };
  }
  if (provider === 'openrouter') {
    if (!apiKey) throw new Error('NO_OPENROUTER_KEY: the OPENROUTER_API_KEY Worker secret is not set.');
    var model = (opts && opts.openrouterModel) || await fetchOpenRouterFreeModel();
    var or = await callOpenAICompatible(OPENROUTER_API_BASE, apiKey, model, prompt, 'OpenRouter');
    return { text: or.text, provider: 'openrouter', model: or.model, usage: or.usage, rateLimit: or.rateLimit };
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
  // Decision 12: a question the agents could NOT verify goes to a human
  // immediately, whatever the confidence — an unverifiable solution is
  // never presented as correct. A skeptic "break" is the same: the
  // question is broken and needs a human, so it never reads 'ok'.
  var human = !!parsed.needsHuman || parsed.verified === false || parsed.solutionVerified === false || parsed.verdict === 'break';
  return {
    decision: human ? 'human' : 'ok',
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
    if (!keys[provider] || !keys[provider].length) {
      runs.push({ provider: provider, ok: false, error: 'NO_KEY', detail: 'No API key for provider ' + provider + '.' });
      continue;
    }
    var call = null;
    var legKeySlot = 0;
    if (provider === 'groq') {
      // Speedup S3: the Groq leg follows the same split routing +
      // in-Groq failover as a normal run (same agent, same chain).
      var chained = await callGroqChain(promptFn(body.input || {}), keys, env, agent.id, body.input);
      if (!chained.ok) {
        runs.push({ provider: provider, ok: false, error: chained.error, detail: chained.detail });
        continue;
      }
      call = chained.call;
      legKeySlot = chained.keySlot;
    } else if (provider === 'gemini') {
      // Multi-key rotation: the Gemini leg tries the keys in
      // round-robin order (same chain as a normal run).
      var gchained = await callGeminiChain(promptFn(body.input || {}), keys.gemini, env);
      if (!gchained.ok) {
        runs.push({ provider: provider, ok: false, error: gchained.error, detail: gchained.detail });
        continue;
      }
      call = gchained.call;
      legKeySlot = gchained.keySlot;
    } else {
      // OpenRouter: single spare key, no rotation.
      var g = await guardCheck(provider, env);
      if (!g.ok) {
        runs.push({ provider: provider, ok: false, error: g.error, detail: g.detail });
        continue;
      }
      await guardCount(provider, env, g);
      try {
        call = await callProvider(provider, promptFn(body.input || {}), keys.openrouter[0].key, { openrouterModel: body.openrouterModel });
      } catch (err) {
        runs.push({ provider: provider, ok: false, error: 'MODEL_ERROR', detail: String((err && err.message) || err).slice(0, 500) });
        continue;
      }
    }
    var parsed;
    try {
      parsed = parseModelJson(call.text);
    } catch (err) {
      runs.push({ provider: provider, ok: false, error: 'MODEL_ERROR', detail: String((err && err.message) || err).slice(0, 500) });
      continue;
    }
    var ruled = applyConfidenceRule(agent, makeDecision(agent, parsed));
    runs.push({ provider: provider, model: call.model, keySlot: legKeySlot, ok: true, decision: ruled.decision, confidence: ruled.confidence, reason: ruled.reason, result: ruled.result, serverMs: Date.now() - legStarted, usage: call.usage, rateLimit: call.rateLimit || null });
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
  out.rateLimit = null; // the composite carries none; each leg carries its own
  out.curriculumVersion = (body && body.input && body.input.curriculumVersion) || CURRICULUM_VERSION;
  out.crosscheck = { agree: agree, providers: providers, runs: runs, agreementNote: AGREEMENT_NOTE };
  return json(out);
}

async function runAgent(agent, body, env, request) {
  var started = Date.now();
  var serverMs = function () { return Date.now() - started; };
  if (agentStopped(agent, body)) {
    return json({ agent: agent.id, stage: agent.stage, decision: 'human', reason: 'Agent is stopped (emergency stop) — routed to a human. The rest of the pipeline is unaffected.', confidence: 0, provider: 'gemini', model: null, serverMs: serverMs(), usage: null, rateLimit: null }, 423);
  }
  // General Reviewer is Muse — the review happens in the Muse loop,
  // not in the worker. The worker prepares the brief (question + all
  // prior agent decisions + the decision-memory reminder) and routes it
  // to Muse; no model call, no API key needed here.
  if (agent.id === 'general-reviewer') {
    var brief = {
      question: (body && body.input && body.input.question) || {},
      priorDecisions: (body && body.input && body.input.decisions) || [],
      decisionMemoryNote: 'Consult agents/decision-memory.json rules before recommending. Final approval is human (team + Dr Omar).',
      // Decision memory (DM-001–DM-007) the reviewer consults first.
      decisionMemoryRules: DECISION_MEMORY.map(function (r) { return { id: r.id, source: r.source, rule: r.rule }; })
    };
    return json({ agent: agent.id, stage: agent.stage, decision: 'human', reason: 'General Reviewer is Muse — the review happens in the Muse loop, not in the worker. Brief prepared.', confidence: 100, result: { brief: brief }, provider: 'gemini', model: null, serverMs: serverMs(), usage: null, rateLimit: null });
  }
  var promptFn = PROMPTS[agent.id];
  if (!promptFn) return json({ error: 'NO_PROMPT', agent: agent.id }, 500);
  if (body && body.crosscheck) return runCrosscheck(agent, body, env, request, started);
  var keys = resolveProviderKeys(body, request, env);
  var order = resolveProviderOrder(body);
  var keyed = order.filter(function (p) { return keys[p].length > 0; });
  if (!keyed.length) {
    return json({ error: 'NO_API_KEY', agent: agent.id, detail: 'No API key for any of the requested providers (' + order.join(', ') + '). Supply a Gemini key per batch as body apiKey or the x-gemini-key header, or set GEMINI_API_KEY / GROQ_API_KEY / OPENROUTER_API_KEY as Worker secrets — keys are never stored in the repo.' }, 503);
  }
  var attempts = [];
  var usedKeySlot = 0;
  for (var i = 0; i < keyed.length; i++) {
    var provider = keyed[i];
    var call = null;
    if (provider === 'groq') {
      // Speedup S3: the Groq step follows the split routing (the
      // model chain for this agent) with in-Groq failover. The chain
      // helper does the per-model guard checks + counts + token
      // recording; a failed model is recorded in the trace, and the
      // step only fails over to the next provider when every model
      // in the chain failed.
      var chained = await callGroqChain(promptFn(body.input || {}), keys, env, agent.id, body.input);
      if (!chained.ok) {
        attempts.push({ provider: 'groq', ok: false, error: chained.error, detail: chained.detail });
        continue;
      }
      call = chained.call;
      usedKeySlot = chained.keySlot;
      attempts = attempts.concat(chained.failedAttempts);
    } else if (provider === 'gemini') {
      // Multi-key rotation: the Gemini step tries the keys in
      // round-robin order (callGeminiChain); a 429 / capped key
      // fails over to the next key in the same request.
      var gchained = await callGeminiChain(promptFn(body.input || {}), keys.gemini, env);
      if (!gchained.ok) {
        attempts.push({ provider: 'gemini', ok: false, error: gchained.error, detail: gchained.detail });
        continue;
      }
      call = gchained.call;
      usedKeySlot = gchained.keySlot;
      attempts = attempts.concat(gchained.failedAttempts);
    } else {
      // OpenRouter: single spare key, no rotation.
      var gc = await guardCheck(provider, env);
      if (!gc.ok) {
        attempts.push({ provider: provider, ok: false, error: gc.error, detail: gc.detail });
        continue;
      }
      await guardCount(provider, env, gc);
      try {
        call = await callProvider(provider, promptFn(body.input || {}), keys.openrouter[0].key, { openrouterModel: body.openrouterModel });
      } catch (err) {
        attempts.push({ provider: provider, ok: false, error: 'MODEL_ERROR', detail: String((err && err.message) || err).slice(0, 500) });
        continue;
      }
    }
    var parsed;
    try {
      parsed = parseModelJson(call.text);
    } catch (err) {
      attempts.push({ provider: call.provider, ok: false, error: 'MODEL_ERROR', detail: String((err && err.message) || err).slice(0, 500) });
      continue;
    }
    // Run trace (Phase 1 observability): the response carries the
    // provider, the model actually used (primary or fallback), the
    // key slot actually used (keySlot, 0 = first key — never a key
    // value), the server-side time and the token counts, so the site
    // can log the full trace without a second call. Additive only —
    // older callers read the same decision fields as before.
    // `attempts` lists every provider tried before the one that
    // answered — and, for Groq, every model in the chain that failed
    // before the one that answered.
    var out = applyConfidenceRule(agent, makeDecision(agent, parsed));
    out.provider = call.provider;
    out.model = call.model;
    out.keySlot = usedKeySlot;
    out.serverMs = serverMs();
    out.usage = call.usage;
    out.rateLimit = call.rateLimit || null;
    out.curriculumVersion = (body && body.input && body.input.curriculumVersion) || CURRICULUM_VERSION;
    out.attempts = attempts.concat([{ provider: call.provider, ok: true, model: call.model, keySlot: usedKeySlot }]);
    return json(out);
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
      res = json({ service: 'msk-review agent company', version: 1, agents: AGENTS.map(function (a) { return { id: a.id, stage: a.stage, enabled: a.enabled }; }), pipelineStages: PIPELINE_STAGES, providers: PROVIDERS, guard: { store: 'kv', binding: GUARD_KV_BINDING }, batch: { tick: 'one agent step per cron tick', cron: BATCH_TICK_CRON, maxQuestions: BATCH_MAX_QUESTIONS, reporter: 'once per batch, at batch end (not per question)' }, groqSplit: { models: { '120b': GROQ_MODELS['120b'], '20b': GROQ_MODELS['20b'], qwen: GROQ_MODELS.qwen }, routing: { classifier: 'qwen/qwen3.8-27b -> openai/gpt-oss-20b -> openai/gpt-oss-120b', solverWithExcerpt: 'qwen/qwen3.8-27b -> openai/gpt-oss-20b -> openai/gpt-oss-120b', solverWithoutExcerpt: 'openai/gpt-oss-120b only', otherAgents: 'openai/gpt-oss-120b' }, requestCapPerModel: GROQ_REQUEST_CAP_PER_MODEL, tokenCapPerModel: GROQ_TOKEN_CAP_PER_MODEL, tokenCapTotal: GROQ_TOKEN_CAP_PER_MODEL * GROQ_MODEL_KEYS.length * Math.max(groqKeyList(env).length, 1), tokenCapNote: 'TPD is 200,000/day per model per organization (Groq docs); each key is a different Groq account (user-confirmed 2026-12-06) — each model on each key gets its own 200,000/day, so the total scales with models x keys. Per-model TPD is still unverified live (no TPD header); the account limits page + a big batch prove it. Measured load (rotation-proof batch, 2026-12-06): 6,087 tokens/question all-in; 120b 5,076/question all-in (4,393 agents-only, ~83%); qwen 1,011/question; 20b 0. The 120b cap binds first: 200,000 / 4,393 = ~45 q/day/account (~180/day for 4 accounts, steady-state, excerpt-free). The binding constraint is the KV free tier (~40 questions/day), not tokens.' }, rotation: { groqKeys: groqKeyList(env).length, geminiKeys: envGeminiKeyList(env).length, perKeyRequestCap: { groqPerModel: GROQ_REQUEST_CAP_PER_MODEL, gemini: DAILY_CAPS.gemini }, tokenCapNote: 'Groq token cap is PER MODEL 200,000/day (TPD per model per organization) — the request caps AND the token cap multiply per model and per key. Total = 200,000 x 3 models x configured keys.' } });
    } else if (request.method === 'GET' && path === '/agents') {
      res = json({ agents: AGENTS, pipelineStages: PIPELINE_STAGES, confidenceDefault: CONFIDENCE_DEFAULT, providers: [{ id: 'gemini', model: GEMINI_MODEL, fallbackModel: GEMINI_FALLBACK_MODEL, dailyCap: DAILY_CAPS.gemini, keys: envGeminiKeyList(env).length, perKeyDailyCap: DAILY_CAPS.gemini }, { id: 'groq', model: GROQ_MODEL, dailyCap: DAILY_CAPS.groq, dailyCapPerModel: true, keys: groqKeyList(env).length, perKeyDailyCap: GROQ_REQUEST_CAP_PER_MODEL, models: GROQ_MODEL_KEYS.map(function (k) { return { key: k, model: GROQ_MODELS[k], dailyCap: GROQ_REQUEST_CAP_PER_MODEL }; }), tokenCapPerModel: GROQ_TOKEN_CAP_PER_MODEL, tokenCapTotal: GROQ_TOKEN_CAP_PER_MODEL * GROQ_MODEL_KEYS.length * Math.max(groqKeyList(env).length, 1) }, { id: 'openrouter', model: 'read from GET /api/v1/models, default ' + OPENROUTER_DEFAULT_MODEL, dailyCap: DAILY_CAPS.openrouter }], guard: { store: 'kv', binding: GUARD_KV_BINDING } });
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
      } else if (gbody.provider === 'groq' && gbody.model !== undefined && gbody.model !== null && GROQ_MODEL_KEYS.indexOf(gbody.model) === -1) {
        res = json({ error: 'INVALID_MODEL', detail: 'model must be one of: ' + GROQ_MODEL_KEYS.join(', ') }, 400);
      } else if (gbody.key !== undefined && gbody.key !== null && (typeof gbody.key !== 'number' || Math.floor(gbody.key) !== gbody.key || gbody.key < 1 || gbody.key > MAX_KEY_SLOTS || (gbody.provider === 'openrouter' && gbody.key !== 1))) {
        res = json({ error: 'INVALID_KEY', detail: 'key must be 1..' + MAX_KEY_SLOTS + ' (1 = the original secret, 2 = _2, ' + MAX_KEY_SLOTS + ' = _' + MAX_KEY_SLOTS + '); openrouter has one key, so key must be 1.' }, 400);
      } else {
        // /guard/cap: body {provider, cap, model?, key?} — cap is an
        // integer >= 0 (0 blocks the provider entirely); cap null
        // clears the override back to the default. For Groq the cap
        // is PER MODEL (Speedup S3 — RPD is per-model, measured
        // 2026-12-05): without `model` it sets all three models'
        // caps; with `model` ('120b' | '20b' | 'qwen') it sets one
        // model's cap. Multi-key rotation: `key` (1..20) scopes
        // the override to one key slot (1 = the original secret);
        // without `key` it sets slot 0, exactly as before rotation.
        var capSlot = (typeof gbody.key === 'number') ? gbody.key - 1 : 0;
        if (gbody.cap === null || gbody.cap === undefined) {
          if (gbody.provider === 'groq') {
            var clearKeys = gbody.model ? [gbody.model] : GROQ_MODEL_KEYS;
            for (var ci = 0; ci < clearKeys.length; ci++) await guardKv(env).delete(guardCapKey('groq', clearKeys[ci], capSlot));
            res = json({ ok: true, provider: 'groq', cap: DAILY_CAPS.groq, perModel: true, override: false, key: capSlot + 1, perKey: true });
          } else {
            await guardKv(env).delete(guardCapKey(gbody.provider, null, capSlot));
            res = json({ ok: true, provider: gbody.provider, cap: DAILY_CAPS[gbody.provider], override: false, key: capSlot + 1, perKey: true });
          }
        } else if (typeof gbody.cap !== 'number' || Math.floor(gbody.cap) !== gbody.cap || gbody.cap < 0) {
          res = json({ error: 'INVALID_CAP', detail: 'cap must be an integer >= 0, or null to clear the override.' }, 400);
        } else {
          if (gbody.provider === 'groq') {
            var setKeys = gbody.model ? [gbody.model] : GROQ_MODEL_KEYS;
            for (var si = 0; si < setKeys.length; si++) await guardKv(env).put(guardCapKey('groq', setKeys[si], capSlot), String(gbody.cap));
            res = json({ ok: true, provider: 'groq', cap: gbody.cap, perModel: true, override: true, key: capSlot + 1, perKey: true });
          } else {
            await guardKv(env).put(guardCapKey(gbody.provider, null, capSlot), String(gbody.cap));
            res = json({ ok: true, provider: gbody.provider, cap: gbody.cap, override: true, key: capSlot + 1, perKey: true });
          }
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
    } else if (request.method === 'POST' && path === '/batch/create') {
      var bauth = checkRunAuth(request, env);
      if (!bauth.ok) {
        res = json({ error: bauth.error, detail: bauth.detail }, bauth.status);
      } else if (!guardKv(env)) {
        res = json({ error: 'GUARD_STORE_UNAVAILABLE', detail: 'The batch store is the same KV binding as the cost guard (' + GUARD_KV_BINDING + ') — it is not attached.' }, 503);
      } else {
        var bbody = {};
        try { bbody = await request.json(); } catch (e) { bbody = {}; }
        var bproblems = batchValidateCreate(bbody);
        if (bproblems.length) {
          res = json({ error: 'INVALID_BATCH', problems: bproblems }, 400);
        } else {
          var existing = await batchGetActive(env);
          if (existing && batchIsResumable(existing.status)) {
            res = json({ error: 'BATCH_ACTIVE', detail: 'A batch is already ' + existing.status + ' (' + existing.id + ', ' + existing.qids.length + ' questions). Pause or stop it before creating another.' }, 409);
          } else {
            var batchId = batchNewId();
            // Speedup S1: the extractor runs at PDF import, never per
            // question — the per-question pipeline is the other 6
            // agents. (The site excludes it too; the tick below also
            // skips it defensively for batches created before this.)
            // Speedup S2: the reporter runs ONCE per batch, at batch
            // end — never per question (same treatment as the
            // extractor: excluded here, skipped defensively by the
            // tick for older batches). The per-question pipeline is
            // now 5 agents.
            var agentIds = AGENTS.filter(function (a) { return a.enabled !== false; }).map(function (a) { return a.id; });
            var disabled = Array.isArray(bbody.disabledAgents) ? bbody.disabledAgents.filter(function (id) { return typeof id === 'string'; }) : [];
            agentIds = agentIds.filter(function (id) { return id !== 'extractor' && id !== 'reporter' && disabled.indexOf(id) === -1; });
            if (!agentIds.length) {
              res = json({ error: 'INVALID_BATCH', problems: ['all agents are disabled — enable at least one'] }, 400);
            } else {
              var rec = {
                id: batchId,
                status: 'active',
                selection: bbody.selection,
                qids: bbody.questions.map(function (q) { return q.qid; }),
                agentIds: agentIds,
                provider: (bbody.provider && bbody.provider !== 'auto') ? bbody.provider : 'auto',
                disabledAgents: disabled,
                curriculumVersion: CURRICULUM_VERSION,
                pos: { qi: 0, ai: 0 },
                stats: { stepsDone: 0, callsMade: 0, tokensUsed: 0, questionsDone: 0, questionsNeedsHuman: 0 },
                stoppedReason: null,
                stoppedDay: null,
                createdAt: Date.now(),
                createdBy: bbody.createdBy || 'admin',
                finishedAt: null,
                // Speedup S2: the batch-end reporter state. 'pending'
                // until the reporter runs (done / error / skipped).
                report: null,
                reportStatus: 'pending',
                reportAttempts: 0,
                reportError: null,
                // Review fixes: the staged report reads. reportEntries
                // + reportErrorDecisions accumulate across ticks (at
                // most BATCH_REPORT_READ_PER_TICK records per tick);
                // reportStartedAt bounds the phase with the timeout.
                reportReadOffset: 0,
                reportEntries: [],
                reportErrorDecisions: 0,
                reportStartedAt: null
              };
              var kv = guardKv(env);
              for (var qi = 0; qi < bbody.questions.length; qi++) {
                var qq = bbody.questions[qi];
                await kv.put(batchQuestionKey(batchId, qq.qid), JSON.stringify({
                  qid: qq.qid,
                  payload: { qid: qq.qid, question: qq.question, originalFile: qq.originalFile || 'unknown', sourceType: qq.sourceType || 'unknown', curriculumExcerpt: qq.curriculumExcerpt || null, curriculumCitation: qq.curriculumCitation || null, curriculumExcerptMissing: qq.curriculumExcerptMissing === true, curriculumVersion: qq.curriculumVersion || CURRICULUM_VERSION, optionCount: typeof qq.optionCount === 'number' ? qq.optionCount : null },
                  decisions: [],
                  attempts: {},
                  outcome: null,
                  perQuestion: null
                }));
              }
              await kv.put(batchKey(batchId), JSON.stringify(rec));
              await kv.put(BATCH_ACTIVE_KEY, batchId);
              res = json({ ok: true, batchId: batchId, questions: rec.qids.length, agents: agentIds, status: 'active' });
            }
          }
        }
      }
    } else if (request.method === 'POST' && (path === '/batch/pause' || path === '/batch/resume' || path === '/batch/stop')) {
      var bcauth = checkRunAuth(request, env);
      if (!bcauth.ok) {
        res = json({ error: bcauth.error, detail: bcauth.detail }, bcauth.status);
      } else if (!guardKv(env)) {
        res = json({ error: 'GUARD_STORE_UNAVAILABLE', detail: 'The batch store (' + GUARD_KV_BINDING + ') is not attached.' }, 503);
      } else {
        var brec = await batchGetActive(env);
        if (!brec) {
          res = json({ error: 'NO_BATCH', detail: 'No batch exists yet.' }, 404);
        } else if (path === '/batch/pause' && brec.status === 'active') {
          brec.status = 'paused';
          brec.stoppedReason = 'Paused by an admin.';
          await batchPutRecord(env, brec);
          res = json({ ok: true, batchId: brec.id, status: 'paused' });
        } else if (path === '/batch/resume' && (brec.status === 'paused' || brec.status === 'paused-cap' || brec.status === 'paused-error')) {
          brec.status = 'active';
          brec.stoppedReason = null;
          brec.stoppedDay = null;
          // Follow-up fixes: reset the report clock on resume (see
          // the auto-resume in batchTick) — a batch paused by the
          // cap and resumed the next day must not time out.
          brec.reportStartedAt = null;
          await batchPutRecord(env, brec);
          res = json({ ok: true, batchId: brec.id, status: 'active' });
        } else if (path === '/batch/stop' && batchIsResumable(brec.status)) {
          brec.status = 'stopped';
          brec.stoppedReason = 'Stopped by an admin — remaining questions stay unprocessed.';
          brec.finishedAt = Date.now();
          await batchPutRecord(env, brec);
          res = json({ ok: true, batchId: brec.id, status: 'stopped' });
        } else {
          res = json({ error: 'INVALID_BATCH_STATE', detail: 'Cannot ' + path.slice('/batch/'.length) + ' a batch in status ' + brec.status + '.' }, 409);
        }
      }
    } else if (request.method === 'GET' && path === '/batch/status') {
      var bsauth = checkRunAuth(request, env);
      if (!bsauth.ok) {
        res = json({ error: bsauth.error, detail: bsauth.detail }, bsauth.status);
      } else if (!guardKv(env)) {
        res = json({ error: 'GUARD_STORE_UNAVAILABLE', detail: 'The batch store (' + GUARD_KV_BINDING + ') is not attached.' }, 503);
      } else {
        var sbrec = await batchGetActive(env);
        if (!sbrec) {
          res = json({ ok: true, batch: null, questions: [] });
        } else {
          var spage = batchPageParams(url);
          var stotal = sbrec.qids.length;
          var send = Math.min(stotal, spage.offset + spage.limit);
          var sums = [];
          var kv2 = guardKv(env);
          for (var si = spage.offset; si < send; si++) {
            var sraw = await kv2.get(batchQuestionKey(sbrec.id, sbrec.qids[si]));
            var sqs = null;
            try { sqs = sraw ? JSON.parse(sraw) : null; } catch (e) { sqs = null; }
            sums.push(sqs ? batchQuestionSummary(sqs) : { qid: sbrec.qids[si], done: false, needsHuman: false, stepsDone: 0, lastAgent: null, outcome: null });
          }
          res = json({ ok: true, batch: sbrec, questions: sums, offset: spage.offset, limit: spage.limit, total: stotal, hasMore: send < stotal });
        }
      }
    } else if (request.method === 'GET' && path === '/batch/sync') {
      var byauth = checkRunAuth(request, env);
      if (!byauth.ok) {
        res = json({ error: byauth.error, detail: byauth.detail }, byauth.status);
      } else if (!guardKv(env)) {
        res = json({ error: 'GUARD_STORE_UNAVAILABLE', detail: 'The batch store (' + GUARD_KV_BINDING + ') is not attached.' }, 503);
      } else {
        var ybrec = await batchGetActive(env);
        if (!ybrec) {
          res = json({ ok: true, batch: null, questions: [] });
        } else {
          var ypage = batchPageParams(url);
          var ytotal = ybrec.qids.length;
          var yend = Math.min(ytotal, ypage.offset + ypage.limit);
          var full = [];
          var kv3 = guardKv(env);
          for (var yi = ypage.offset; yi < yend; yi++) {
            var yraw = await kv3.get(batchQuestionKey(ybrec.id, ybrec.qids[yi]));
            var yqs = null;
            try { yqs = yraw ? JSON.parse(yraw) : null; } catch (e) { yqs = null; }
            if (yqs) full.push(yqs);
          }
          res = json({ ok: true, batch: ybrec, questions: full, offset: ypage.offset, limit: ypage.limit, total: ytotal, hasMore: yend < ytotal });
        }
      }
    } else {
      res = json({ error: 'NOT_FOUND', path: path }, 404);
    }
    // Every response carries the CORS headers (when the caller is the
    // site origin), including errors — the browser must be able to read
    // a 503 NO_API_KEY or a 404 to show it to the user.
    return withCors(res, request);
  },

  // Cron Trigger: one agent step per tick. The schedule itself lives in
  // wrangler.toml [triggers] — and, because API script uploads replace
  // the trigger list (same lesson as the KV binding), it must be
  // re-applied after every API deploy (dashboard or the schedules API).
  // A tick that throws is lost (Cloudflare never retries a cron), so
  // batchTick never throws: it returns a result object instead.
  async scheduled(event, env, ctx) {
    return batchTick(env);
  }
};
