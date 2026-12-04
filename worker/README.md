# Agent-company Worker — deploy guide

> Skeleton for phases 5–6. Nothing here is live yet: deploying needs a
> human with a Cloudflare account. **No API keys in this repo, ever.**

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

- No Cloudflare account is connected to this repo, and no Gemini key
  exists here. Both are human steps; nothing in this repo invents them.
- The worker is stateless in this skeleton: the caller (site or batch
  runner) persists audit entries to Firebase `/audit` and updates each
  question's `pipeline.stage`. A KV/Durable-Object store is a later step
  if the team wants the worker to remember state.

## Local check (no account needed)

```sh
node --check worker/src/index.js   # syntax only
npm test                            # also validates agents.json + decision-memory.json
```
