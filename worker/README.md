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
| `POST /run/:agent` | Run one agent on one input. Body: `{ "input": {...}, "apiKey": "…", "disabledAgents": ["solver"] }`. The Gemini key is resolved in order — body `apiKey`, `x-gemini-key` header, then the `GEMINI_API_KEY` Worker secret — and is never stored in the repo. Returns the decision + confidence + reason, with the confidence rule and emergency stop already applied. |
| `POST /audit` | Validates one audit-log entry shape (the caller persists it to Firebase `/audit`). |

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
   in this repo.

## What is blocked

- The live Worker is the pre-CORS build. The CORS build in this repo
  goes live only when a human redeploys it (`wrangler deploy` from this
  repo, or sync / re-point the Cloudflare connection — see the note at
  the top). Until then the site must not call the Worker.
- The Gemini key is a human step: set it as a secret
  (`wrangler secret put GEMINI_API_KEY`) or supply it per batch. No key
  exists in this repo, and nothing here invents one.
- The worker is stateless in this skeleton: the caller (site or batch
  runner) persists audit entries to Firebase `/audit` and updates each
  question's `pipeline.stage`. A KV/Durable-Object store is a later step
  if the team wants the worker to remember state.

## Local check (no account needed)

```sh
node --check worker/src/index.js   # syntax only
npm test                            # also validates agents.json + decision-memory.json
```
