# Agent-company Worker — deploy guide

> Deployed 2026-12-04 at https://msk-review-agents.jbdh2164.workers.dev/
> (Cloudflare account of the user). **No API keys in this repo, ever.**
> Auto-deploy follows the clone repo `Abdo217869/msk-review-agents`,
> not this repo — a push here does not redeploy the live Worker; redeploy
> from this repo with `wrangler deploy`, or sync / re-point the connection.

## What this is

A Cloudflare Worker that coordinates the agent company
(`docs/agents.md`, `agents/agents.json`). It does not hold the bank, does
not approve or delete anything, and stores no keys.

Endpoints:

| Method + path | What it does |
|---|---|
| `GET /` | Service status + agent list + pipeline stages |
| `GET /agents` | Full registry (stages, thresholds, permissions) |
| `POST /run/:agent` | Run one agent on one input. Requires the shared run token (see below). Body: `{ "input": {...}, "apiKey": "…", "disabledAgents": ["solver"] }`. The Gemini key is resolved in order — body `apiKey`, `x-gemini-key` header, then the `GEMINI_API_KEY` Worker secret — and is never stored in the repo. Returns the decision + confidence + reason, with the confidence rule and emergency stop already applied. Run trace (Phase 1): every decision response also carries `provider` (the provider actually used), `model` (the model actually used — primary or fallback), `serverMs` (server-side time around the model call) and `usage` (`{prompt, completion, total, thoughts, cached}` from Gemini `usageMetadata`, or `null`; `total` is Gemini's own number and may exceed prompt + completion because thinking tokens are counted in it). The general-reviewer returns `model: null`, `usage: null` and a small `serverMs` (no model call). Rate-limited: 30 calls per minute per IP. **Multi-provider (Phase 2):** the worker can also call Groq (`openai/gpt-oss-120b`) and OpenRouter (`:free` models) through one OpenAI-compatible path; see below. |
| `POST /run/:agent` with `crosscheck: true` | Run the same agent on two providers (default Gemini + Groq, or `crosscheckProviders: ["gemini", "groq"]`) and return both decisions plus `crosscheck: {agree: true/false/null, providers, runs, agreementNote}`. **Agreement is agreement only — it is never proof of correctness**; ground truth is the human-written answer sources. |
| `POST /guard/stop`, `POST /guard/start`, `POST /guard/cap`, `GET /guard/status` | Cost-guard control (Phase 2, token required): stop/start a provider, set a per-provider daily cap override (`{provider, cap}`, `cap: null` clears the override; optional `key` 1–20 scopes it to one key slot), and read each provider's stopped flag, today's count and cap (with a per-key breakdown). See below. |
| `POST /batch/create`, `POST /batch/pause`, `POST /batch/resume`, `POST /batch/stop`, `GET /batch/status`, `GET /batch/sync` | Batch runner (Phase 3, token required): create a batch of questions, pause/resume/stop it, read its progress, and fetch the full recorded decisions for applying them to the bank. See below. |
| `POST /audit` | Validates one audit-log entry shape (the caller persists it to Firebase `/audit`). |

## Gemini model

The Worker calls `POST https://generativelanguage.googleapis.com/v1beta/models/<model>:generateContent`.
The model is `gemini-3.6-flash` (verified 2026-12-04 against Google's
models page, ai.google.dev/gemini-api/docs/models). The page lists as
Stable: `gemini-3.8-flash`, `gemini-3.6-flash`, `gemini-3.5-flash-lite`,
`gemini-3.1-flash-lite` — there is NO plain `gemini-3.5-flash`
endpoint. The proof: on 2026-12-04 our own calls to
`gemini-3.5-flash` came back with a quota error naming model
`gemini-3.6-flash` (GenerateRequestsPerDayPerProjectPerModel-FreeTier,
20/day) — the API routes 3.5-flash requests to 3.6-flash. The old id
`gemini-2.0-flash` was shut down by Google on 2026-06-01 and returns 404
on every call; `gemini-2.5-flash` is deprecated and routes to
`gemini-3.5-flash-lite`. If the primary id 404s OR 429s, the Worker
retries once with `gemini-3.5-flash-lite`, which has its own separate
20/day free quota. A `MODEL_ERROR` response carries the full
Gemini error body in `detail`, so the body — which names the missing
model — is the proof of a retired id.

## Multi-provider (Phase 2)

One OpenAI-compatible call path covers Groq and OpenRouter
(`POST <base>/chat/completions`, `temperature: 0`):

| Provider | Base URL | Model | Free tier (verified 2026-12-04) | Key |
|---|---|---|---|---|
| Gemini | native `generativelanguage.googleapis.com` | `gemini-3.6-flash` (fallback `gemini-3.5-flash-lite`) | 20 requests/day/model **per key** (multi-key rotation — see below) | body `apiKey` / `x-gemini-key` / `GEMINI_API_KEY` secret (slot 0), `GEMINI_API_KEY_2` … `GEMINI_API_KEY_20` (slots 1–19) |
| Groq | `https://api.groq.com/openai/v1` | `openai/gpt-oss-120b` (default), `openai/gpt-oss-20b`, `qwen/qwen3.8-27b` (Speedup S3 split — see below) | 30 RPM / 1,000 RPD **per model per key** (measured 2026-12-05) / 8,000 TPM / 200,000 TPD **per model per account** (each configured key is a different Groq account, user-confirmed 2026-12-06; per-model TPD is unverified live — no TPD header — the account limits page + a big test batch prove it) ([rate limits](https://console.groq.com/docs/rate-limits)) | `GROQ_API_KEY` Worker secret only (slot 0), `GROQ_API_KEY_2` … `GROQ_API_KEY_20` (slots 1–19) |
| OpenRouter | `https://openrouter.ai/api/v1` | read from `GET /api/v1/models` (see below) | `:free` models: 20 RPM / 50 RPD without credits, 1,000 RPD after ≥ $10 credits ([limits](https://openrouter.ai/docs/api_reference/limits)) | `OPENROUTER_API_KEY` Worker secret only |

Routing: `body.provider` forces one provider (`gemini`, `groq`,
`openrouter`); `body.providers` gives an explicit order; otherwise the
default order is Gemini → Groq → OpenRouter, failing over to the next
provider on 429 / quota / auth / 5xx / network errors. If a provider
has no key it is skipped; with no key anywhere the call answers `503
NO_API_KEY`. Every response reports the provider and model actually
used, plus `attempts` (every provider tried before the one that
answered). Groq and OpenRouter keys come from Worker secrets only —
the site never holds them, and no key is ever logged or returned.

OpenRouter model: the free list rotates weekly, so the model is NOT
hard-coded. The Worker reads `GET /api/v1/models`, keeps the free
models (`:free` ids with zero pricing), prefers
`google/gemma-4-31b-it:free`, then `google/gemma-4-26b-a4b-it:free`,
then `nvidia/nemotron-3.5-lightning:free`, else the first free model
(cached 5 minutes per isolate). `body.openrouterModel` overrides it.
If the list cannot be read, the documented default
`google/gemma-4-31b-it:free` (verified free on 2026-12-04) is used.

Groq model: the Worker routes per agent — classifier and
excerpt-grounded solver on `qwen/qwen3.8-27b` →
`openai/gpt-oss-20b` → `openai/gpt-oss-120b` (in-Groq failover on
5xx); solver WITHOUT a curriculum excerpt stays on
`openai/gpt-oss-120b` only. There is no per-run model override:
the measurement-only `body.groqModel` override was removed
(review fixes, 2026-12-05) — it was the only bypass around the
fabrication protection.

**Speedup S3 — multi-model split (measured 2026-12-05, 20 live Groq
calls; full record in the goal workspace,
`s3-measurements-2026-12-05.md`):** the Worker routes per agent — classifier and
excerpt-grounded solver on `qwen/qwen3.8-27b` → `openai/gpt-oss-20b`
→ `openai/gpt-oss-120b` (in-Groq failover on 5xx); solver WITHOUT a
curriculum excerpt stays on `openai/gpt-oss-120b` only (the smaller
models fabricated curriculum citations and claimed `verified: true`
with no excerpt attached, while 120b honestly abstained); every
other agent stays on 120b (unmeasured on smaller models). The split
routes inside the Worker, so manual runs, cross-check legs and batch
ticks all get the same routing. Measured: RPD is PER-MODEL (each
model's remaining-requests counter starts at 999 and decrements only
on its own calls — 3,000 requests/day across the three models).
**TPD is per model per account, unverified live** (Groq answers no TPD
header), so the token cap is per model per key — 200,000/day each —
and the split does NOT claim 3× questions/day as verified — only the
3× request budget is measured. Measured load (rotation-proof batch,
2026-12-06, 3 questions, 18,262 tokens): 6,087 tokens/question
all-in (5,404 agents-only); 120b 5,076/question all-in (4,393
agents-only, ~83% of the total); qwen 1,011/question (classifier
only); 20b 0 calls. So the 120b cap binds first: 200,000 / 4,393
≈ 45 q/day/account (~180/day for 4 accounts, steady-state,
excerpt-free; real batches with excerpts cost more) until load
spreads — do NOT claim 390/day (that would need the load spread
evenly across models, and it does not: 83% lands on 120b). A big test
batch (after deploy) proves live whether Groq serves past the
per-model caps.
`GET /` reports the routing under `groqSplit`; `GET /agents` lists
the three models with per-model caps.

**Speedup S4 — prompt compression + reason cap (measured
2026-12-05, deterministic, offline):** the approved prompts (PR #43
wording) are compressed by removing redundancy only — no rule,
threshold, chapter, output field, or decision meaning changed. The
shared block now says "keep it to 40 words or fewer" for the reason
(proposal #6), and DM-007 is not re-injected into model prompts
because the shared block already states its substance ("Final
approval is always human"); DM-007 stays in
`agents/decision-memory.json` (canonical) and in the
general-reviewer brief, which carries all 7 rules verbatim. Measured
on fixed inputs: total prompt size 21,591 → 19,873 chars (-8.0%,
~5,398 → ~4,970 est tokens). The live A/B (quality + completion
saving from the reason cap) runs AFTER merge + deploy — it cannot
run pre-merge because the Worker only serves the current prompts
and there is no API field to inject a custom prompt; revert if
quality drops.

## Cross-check (Phase 2)

`POST /run/:agent` with `crosscheck: true` runs the same agent on two
providers (default Gemini + Groq; `crosscheckProviders` picks the two)
and returns both legs plus `crosscheck.agree` (`true` / `false` /
`null` when a leg failed or the output is not comparable). Agreement
compares only the decision-relevant field — classifier: limb +
chapter; solver: answer letter; source-reviewer: source type +
duplicate; skeptic: verdict; extractor: question count. Reporter
output is free text and is not comparable (`agree: null`).

**Agreement is agreement only — it is never proof of correctness.**
Every cross-check response carries
`crosscheck.agreementNote` saying so, and the site must show it
wherever agreement is displayed. Ground truth is the human-written
answer sources.

## Cost guard (Phase 2, enforced in the Worker)

Per-source stop + daily request cap, stored in Cloudflare KV bound as
`MSK_GUARD_KV` (namespace `"msk-review-guard"`, created 2026-12-04;
id `63af6cf441ce46358751629fc255e840`). A stopped provider is never
called, even with a valid token; a provider over its daily cap is not
called either. Defaults are the free-tier daily request caps:
Gemini 20/day **per key**, Groq 1,000/day **per model per key**
(Speedup S3 — RPD is per-model, measured 2026-12-05: 3,000
requests/day across `openai/gpt-oss-120b`, `openai/gpt-oss-20b` and
`qwen/qwen3.8-27b` on ONE key; each additional key adds another
1,000/day/model), OpenRouter 50/day. All three providers are free
tier, so the cap is a REQUEST cap (spend is $0). Counts are per UTC
day and are incremented before the provider call (a failed call still
counts — it still hit the provider). KV has no atomic increment, so
concurrent calls can undercount by one; the cap is a guardrail, not
an exact billing meter.

**Multi-key rotation (2026-12-05, extended to 20 slots 2026-12-05):** Groq rotates round-robin across up to 20 keys (`GROQ_API_KEY` … `GROQ_API_KEY_20`); Gemini rotates across up to 20 keys (`GEMINI_API_KEY` … `GEMINI_API_KEY_20`). If
a key answers 429 or is over its per-key cap, the next key is tried
in the same request. A key that is not configured is skipped, never
breaks a run; the same key value in two slots counts once. Slot 0
(the original secret) keeps the legacy guard keys, so today's counts
carry over a deploy. The round-robin start is derived from the guard
counts (total calls across slots % number of slots) — zero extra KV
writes. Traces and batch decisions carry only the slot number
(`keySlot`), never a key value. OpenRouter stays a single spare key.

**Groq token cap (Speedup S3; per-model since 2026-12-06):** Groq
answers no TPD header, so per-model TPD is unverified live — but
each configured key is a different Groq account (user-confirmed
2026-12-06), and Groq's docs list TPD as 200,000/day per model
per organization, so the Worker enforces a PER-MODEL token cap of
200,000/day: each model on each key gets its own 200,000
tokens/day, total 200,000 x 3 models x configured keys
(2,400,000/day with 4 keys). Tokens are recorded per model per key
after each successful call (`guard:tokens:groq:<model>:<day>` for
slot 0, `guard:tokens:groq:key<N>:<model>:<day>` for slots 1–19);
the cap is checked against that (model, key) bucket only. A big
test batch (after deploy) proves live whether Groq serves past the
per-model caps; if it 429s early, TPD is shared after all and the
cap returns to shared. Honest ceiling (rotation-proof batch,
2026-12-06, measured): 6,087 tokens/question all-in (5,404
agents-only); 120b 5,076/question all-in (4,393 agents-only, ~83%
of the total); qwen 1,011/question; 20b 0 calls. The 120b cap binds
first: 200,000 / 4,393 ≈ 45 q/day/account (~180/day for 4 accounts,
steady-state, excerpt-free) until load spreads — do NOT claim
390/day. The token accounting is best-effort (a
failed token put never fails a run that already succeeded); the
per-model request caps are the primary guard. **Rotation
multiplies the token cap too: the request caps AND the token cap
scale per model and per key.**

**Fail closed:** if the KV binding is missing, every provider call is
refused with `503 GUARD_STORE_UNAVAILABLE`. There is deliberately no
in-memory fallback — an isolate-local guard resets on eviction and is
bypassable. `GET /`, `GET /agents` and `/audit` are unaffected, and
the general-reviewer (no model call) is unaffected.

Control endpoints (all require the `x-worker-token` header, same as
`/run`):

- `POST /guard/stop` `{provider}` — stop a provider (never called).
- `POST /guard/start` `{provider}` — start it again.
- `POST /guard/cap` `{provider, cap, model?, key?}` — set a daily cap override
  (`cap` integer ≥ 0; `0` blocks the provider entirely; `cap: null`
  clears the override back to the default). For Groq the cap is PER
  MODEL: without `model` it sets all three models' caps; with `model`
  (`120b` | `20b` | `qwen`) it sets one model's cap. `key` (1..20)
  scopes the override to one key slot (1 = the original secret, 2 =
  `_2`, …, 20 = `_20`); without `key` it sets slot 0, exactly as before
  rotation. `key` must be 1 for OpenRouter (single key).
- `GET /guard/status` — each provider's stopped flag, today's count
  and cap. For Groq the count/cap are the TOTALS across models, with
  a per-model breakdown in `models` plus `todayTokens` / `tokenCap`
  (the total token cap = 200,000 x 3 models x configured keys). With rotation,
  each Groq model also carries a per-key breakdown in
  `models[<model>].keys` (`[{slot, todayCount, cap, todayTokens,
  tokenCap}]`), and Gemini carries `keys` (`[{slot, todayCount,
  cap}]`); the totals stay SUMS across keys, so the site guard
  panel keeps working. `GET /` reports the rotation under `rotation`
  (key counts per provider, per-key caps, per-model token cap note);
  `GET /agents` reports `keys` + `perKeyDailyCap` per provider.

**One user step remains before this build works live:** attach the KV
binding to the Worker. The namespace already exists; only the binding
is missing. In Cloudflare: Workers & Pages → `msk-review-agents` →
Settings → Bindings → Add binding → KV Namespace → variable name
`MSK_GUARD_KV` → namespace `msk-review-guard` → Deploy. (Deploying
with `wrangler deploy` wires it automatically — the binding is
declared in `worker/wrangler.toml`.) Until the binding is attached,
the live Worker answers `503 GUARD_STORE_UNAVAILABLE` on every run —
by design, so nobody mistakes an unguarded worker for a guarded one.

## Batch runner (Phase 3, server-side)

The pipeline over many questions, driven by a Cron Trigger so the
browser tab never has to stay open. The site only creates the batch,
monitors it, and applies the results to the bank; the model calls
happen on the Worker, one agent step per cron tick.

**Why one step per tick** (free-tier limits, verified 2026-12-05
against the official Cloudflare limits page): Cron Triggers
5/account, CPU 10 ms per cron invocation, wall duration 15 min,
subrequests 50/invocation, KV 1,000 writes/day — and waiting on
network does not count toward CPU. A full 7-agent pass in one tick
does not fit (7 model fetches + guard KV ops approach the subrequest
cap, and the state handling risks the 10 ms CPU budget — and a cron
failure is never retried). One step per tick is ~7 subrequests and
~2–4 ms CPU. At the 1-minute cadence that is 60 steps/hour; with the
per-model token cap the token budget allows ~180 questions/day, so
the token budget is NOT the bottleneck — the KV free tier is (~40
questions/day real ceiling; see 'KV write math' below), until
batch/guard state moves off KV (Durable Object or D1). The cron
pace is never the bottleneck.

**State** (same `msk-review-guard` KV namespace, no new binding):
`batch:active` (the batch the ticks advance), `batch:<id>` (record:
status, selection, qids, agent ids, position, stats, stop reason,
report, reportStatus, reportAttempts, reportError), `batch:<id>:q:<qid>`
(payload + recorded decisions + attempts + outcome + perQuestion).
Only one batch is resumable at a time; create refuses with
`409 BATCH_ACTIVE` while one is.

**Tick:** reads the position; skips already-recorded steps without
a model call (idempotent resume); builds the agent input exactly
like the site (excerpt to solver/skeptic/source-reviewer only,
missing excerpt recorded as missing; Speedup S2: the skeptic also
gets the solver's recorded answer, `solverAnswer`, so it checks the
proposed answer instead of re-solving blind — `solverAnswerMissing`
when there is none); calls `runAgent` in-process (same guard, same
failover, no crosscheck). A guard error pauses the batch at that
exact step (`paused-cap`, auto-resumes the next UTC day); a model
error retries next tick, up to 3 attempts, then records an `error`
decision. When a question's steps finish, the outcome is derived:
needs-human when any step but the general-reviewer (whose `human`
decision is only a brief for Muse) came back `human` or `error` —
and the deterministic per-question summary (`perQuestion`) is stored
with the question, derived from the recorded decisions (no reporter
call per question). The tick never marks a question
`reported`/`done` — those transitions happen only on the site at
sync, through the same review gate the single-question flow uses,
and only after human approval.

**Batch-end reporter (Speedup S2):** the reporter runs ONCE per
batch, not per question — 5 agents per question instead of 6
(the extractor was already out since Speedup S1). When every
question is done, the next tick runs the reporter once on the
compact batch summary (counts + the stored per-question entries,
capped at 120 — above that only the problem questions are listed)
and stores the overall report on the batch record
(`report`/`reportStatus`); only then is the batch `finished`.
Cap errors pause like a normal step; model errors retry up to 3
times, then `reportStatus` is `error` and the batch finishes
anyway (the per-question summaries are already stored); a disabled
reporter gives `reportStatus: 'skipped'`. The site shows the report
on the Agents page; it is not applied to the bank.

**Follow-up fixes (2026-12-05):** each question's per-question
summary is staged into the report fields as the question finishes,
so the report phase does not re-read all questions at the end (a
500-question batch would otherwise cost ~50 ticks of reads); the
report phase only reads gaps (batches finished before this change).
The 60-minute report timeout resets when the batch is paused or
resumed, so a batch paused by the cost guard and resumed the next
day does not end with `reportStatus: 'error'`. Agent reasons are
capped at 40 words in code (the S4 prompt cap alone did not
enforce it). `solutionConfirmed` is true only when the solver's
answer is verified AND the skeptic actually checked it (decision
`ok`) and did not break it — a missing, errored, or `human`
skeptic never confirms a solution.

**Endpoints** (all require the `x-worker-token` header):
`POST /batch/create` `{questions: [{qid, question, text,
originalFile, sourceType, curriculumExcerpt?, curriculumCitation?,
curriculumVersion?}], selection: {rule, sourceFile?}, provider?,
disabledAgents?, createdBy?}` (max 500 questions, qids unique);
`POST /batch/pause`, `/batch/resume`, `/batch/stop` (operate on the
active batch); `GET /batch/status` (record + per-question
summaries) and `GET /batch/sync` (record + full per-question
states for applying) page with `?offset=&limit=` (default 40,
max 40) and return `total` + `hasMore` — the site loops until it
has them all. `GET /` reports the batch tick (`one agent step per
cron tick`).

**Post-merge step — the Cron Trigger:** the schedule lives in
`worker/wrangler.toml` (`[triggers] crons = ["* * * * *"]`), but an
API script upload replaces the trigger list (same lesson as the KV
binding), so after every API deploy re-apply it: Workers & Pages →
`msk-review-agents` → Settings → Triggers → Add Cron Trigger
(`* * * * *`), or `PUT /accounts/{id}/workers/scripts/
msk-review-agents/schedules`. Until the trigger is set, the batch
endpoints work but no tick runs — the batch simply waits.

**KV write math (worst case, 40 questions/day):** creation ~1 put
per question + 2 batch puts + 1 guard-count put per model call
(5/question — the general-reviewer calls no model, and the reporter
runs once per batch instead of per question) ≈ 720 puts/day against
the 1,000/day free cap. Under, but not by much; the KV write cap —
not the token budget — is what bounds the day (≈40 questions/day),
and a put failure pauses the batch with a clear
error instead of losing decisions.

## Run token + rate limit

CORS only stops browsers — anyone who knows the Worker URL can `POST
/run/...` with curl and burn the team's Gemini key (verified live:
a request with no key and no `Origin` still reached Gemini through
the env secret). So `/run` requires a shared secret:

- Set it in Cloudflare (Workers > `msk-review-agents` > Settings >
  Variables and Secrets) as a secret named `WORKER_TOKEN`. Only a
  human with the account can do this; the value never goes in the repo.
- Callers send it as the `x-worker-token` header. The site has a
  password field on the Agents screen (admin only) that saves it to
  `localStorage` on that device — it is never committed to the repo.
  For curl: `-H "x-worker-token: <token>"`.
- Fail closed: if `WORKER_TOKEN` is not set, `/run` answers `503
  WORKER_TOKEN_NOT_SET`; a missing or wrong token answers `401
  UNAUTHORIZED`. `GET /` and `GET /agents` stay public (no key spend).
- A second secret, `WORKER_TOKEN_2`, is accepted too — either token
  passes, and the first one keeps working unchanged. It exists so the
  agent (Muse) can test `/run` with its own token, without sharing the
  team's token; rotate it without touching `WORKER_TOKEN`. Set it the
  same way in Cloudflare.
- Rate limit: 30 `/run` calls per minute per IP (sliding window,
  in-memory per isolate — best-effort, not a global cap). Over that,
  `429 RATE_LIMITED` with `Retry-After: 60`.

Honest limit: the site sends this token from the browser, so anyone
who opens the site can read it from the page — the token stops blind
drive-by abuse, it is not a lock. The rate limit caps what a leaked
token can burn. Real per-reviewer auth is a later step.

## Request shape for /run/:agent

The prompt is built from `body.input` — a field the caller sends in
the wrong place is silently ignored (the model then sees an empty
prompt and answers `confidence: 0`):

- classifier / source-reviewer: `{ "input": { "question": "<stem + options as text>" } }`
- extractor: `{ "input": { "text": "<raw text to extract from>" } }`
- solver / skeptic / reporter: `{ "input": { ...any JSON... } }` (the
  whole input object is passed to the prompt)
- general-reviewer: `{ "input": { "question": {...}, "decisions": [...] } }`
  (no model call — the Worker prepares the brief for Muse)

The site already sends `input.question` (and `input.text`) this way;
a body with an `items` field, for example, reaches no prompt at all.

## CORS

The site calls the Worker from the browser, so the Worker answers
`OPTIONS` preflight and adds `Access-Control-Allow-Origin` for
`https://ahmedhussien123.github.io` only (never `*`) to every
response, including errors — the browser must be able to read a `503
NO_API_KEY` to show it. Any other origin gets no allow header.
Until a build with this is deployed, browser calls from the site are
rejected by the browser with no clear error, so the site must not be
wired to the Worker before the CORS build is live.

## Deploy (human steps)

1. Install Wrangler: `npm install -g wrangler` (needs Node 18+).
2. `wrangler login` (Cloudflare account — a human's; the free tier is
   enough).
3. From this repo: `cd worker && wrangler deploy`.
4. The Worker URL is printed by Wrangler, e.g.
   `https://msk-review-agents.<subdomain>.workers.dev`.
5. Use it: `POST <url>/run/classifier` with a body containing `input`
   and the caller's own Gemini key. The key is resolved in order:
   body `apiKey`, `x-gemini-key` header, then the `GEMINI_API_KEY`
   Worker secret. Without a key anywhere the call answers
   `503 NO_API_KEY` — that is the designed behaviour.
6. (Recommended) Set a shared key as a secret so calls need no
   per-call key: `wrangler secret put GEMINI_API_KEY`. Only a human
   with the account can do this; the secret lives in Cloudflare, never
   in this repo. Extra keys for rotation are the same kind of secret:
   `wrangler secret put GROQ_API_KEY_2`, `GROQ_API_KEY_3`,
   `GEMINI_API_KEY_2`, `GEMINI_API_KEY_3` — a key that is not set is
   simply skipped, so a deploy is safe before all of them exist.

## What is blocked

- The live Worker must be redeployed after any change under `worker/`
  (`wrangler deploy` from this repo, or the Cloudflare API — auto-deploy
  follows the clone repo, not this repo). The CORS build was deployed
  2026-12-04; until a new build is deployed the same way, the live
  Worker keeps running the older code.
- The Gemini key is a human step: set it as a secret
  (`wrangler secret put GEMINI_API_KEY`) or supply it per batch. No key
  exists in this repo, and nothing here invents one.
- Phase 2 needs two more secrets the same way:
  `wrangler secret put GROQ_API_KEY` (a NEW Groq key for MSK, never
  the Hermes key) and `wrangler secret put OPENROUTER_API_KEY`.
  Both are already set in the live Worker's dashboard (2026-12-04).
- Phase 2 also needs the KV binding attached (see the cost-guard
  section above): the `msk-review-guard` namespace already exists;
  attach it as variable `MSK_GUARD_KV` in the dashboard, or deploy
  with `wrangler deploy` (the binding is in `worker/wrangler.toml`).
  Until then the live Worker refuses every run with
  `503 GUARD_STORE_UNAVAILABLE` — by design.
- The worker keeps no question state: the caller (site or batch
  runner) persists audit entries to Firebase `/audit` and updates each
  question's `pipeline.stage`. The KV store holds ONLY the cost-guard
  state (per-provider stops, daily counts, cap overrides) — never
  questions, decisions, or keys.

## Local check (no account needed)

```sh
node --check worker/src/index.js   # syntax only
npm test                            # also validates agents.json + decision-memory.json
```
