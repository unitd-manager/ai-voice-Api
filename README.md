# voice-agent-saas

AI Voice Agent SaaS backend: Node.js (ESM, JavaScript only), Express, MySQL + Prisma, Redis/BullMQ, Qdrant, Vapi (behind a provider abstraction), Stripe, S3-compatible storage, SMTP.

## Quick start
```bash
cp .env.example .env                       # set JWT secrets (openssl rand -hex 48); ENCRYPTION_KEY required in production
docker compose up -d mysql redis qdrant
npm install
npx prisma generate
npm run prisma:migrate:init                # FIRST RUN ONLY: creates prisma/migrations/<ts>_init from the schema — commit it
npm run seed                               # plans (trial/starter/growth/business/enterprise); do this BEFORE registering users
npm run dev                                # API on :3000      (docs: /api/v1/docs, health: /health, readiness: /ready)
npm run worker                             # background jobs (ingestion, post-call, webhooks, recordings, daily maintenance)
```
Production: `docker compose --profile app up --build` (api runs `prisma migrate deploy` on start; worker is a second container). Grant platform-admin with `npm run make-admin -- you@example.com` or set `ADMIN_BOOTSTRAP_EMAIL` (applied only after that email is verified).

## What you must supply (accounts/credentials)
Vapi (`VAPI_API_KEY`, `VAPI_WEBHOOK_SECRET`; set the account Server URL to `$APP_URL/api/v1/webhooks/vapi` with the same secret), an OpenAI-compatible LLM and embeddings endpoint, Stripe (create products/prices, save each Price id into `PlanPrice.providerPriceId`; webhook → `/api/v1/webhooks/stripe` for `customer.subscription.*`, `invoice.created|paid|payment_failed`, `checkout.session.completed`), S3-compatible bucket, SMTP (`SMTP_URL`, `EMAIL_FROM`).

## Tests
| Command | What it runs | Needs |
|---|---|---|
| `npm test` | 216 mocked unit/integration tests (HTTP via Supertest, provider HTTP mocked, Prisma mocked) incl. OpenAPI drift check | nothing |
| `npm run db:test-client && npm run test:db` | 38 tests against a **real MySQL/MariaDB** through the real services/HTTP app: auth, tenancy, RBAC, concurrency (usage, credits, reservations, webhook claim, token rotation), call lifecycle, overage | `DATABASE_URL` pointing at a schema-initialised DB (`prisma db push` or migrations) |
| `npm run test:infra` | 23 tests with **real Redis/BullMQ workers, Qdrant, an S3 server (s3rver), an SMTP server, Stripe's `stripe-mock`**, real PDF/DOCX parsing, real MySQL, and a fake OpenAI-compatible server. Includes upload → S3 → worker → embeddings → Qdrant → cited retrieval, post-call analysis via the worker, and the subscription lifecycle through signed Stripe webhooks | MySQL (schema applied), Redis :6379, Qdrant :6333, stripe-mock :12111 (CI uses service containers) |
| `npm run test:live` | opt-in smoke tests against real Vapi / embeddings / Qdrant / LLM | real credentials, `LIVE_TESTS=1` |
| `npm run check:prisma` | every `prisma.<model>.<method>` and compound-unique key in `src/` exists in the schema | generated client |
| `npm run lint:syntax`, `npm run openapi` | parse check; regenerate `openapi/openapi.yaml` from the live router + Zod validators | — |

## Feature status
**Verified** = covered by automated tests (the DB-backed ones ran against MariaDB 10.11 in development). **Implemented, unverified** = code exists, no test exercises it against the real thing.

| Area | Status |
|---|---|
| Config, logging+redaction, error envelope, health/readiness, graceful shutdown, rate limits, security headers | Verified |
| Auth (register/login/refresh rotation + reuse detection + atomic rotation, verify, reset, logout), SMTP email | Verified, including real SMTP delivery to a local SMTP server (no TLS/auth provider tested) |
| Orgs, members, invitations, RBAC, last-owner guard, audit log, API keys, suspension | Verified |
| Account export / deletion | Verified |
| Agents: CRUD, versions, rollback, publish, archive, duplicate, pagination | Verified (publish against mocked provider HTTP) |
| Voice provider abstraction + Vapi adapter: assistants (tools, knowledge search, transfer rules), phone numbers, outbound/inbound calls, `assistant-request`, `tool-calls`, `transfer-destination-request`, status/end-of-call events | Payload and message shapes checked against Vapi's public API reference and exercised with mocked HTTP; **never accepted by a live Vapi account** (`npm run test:live` is the smoke test) |
| Calls: lifecycle, transcripts, usage billing, reservations, inbound call creation, recording ingestion | Verified (recording download uses a mocked fetch) |
| Documents (TXT/PDF/DOCX) → chunk → embed → Qdrant → tenant-filtered retrieval, thresholds, no-answer, citations, reprocess/delete | Verified end-to-end on **real Qdrant, S3 API, BullMQ worker, PDF/DOCX parsers**; embeddings/LLM are a deterministic fake server (real providers: `test:live`) |
| Tool calling (6 kinds), SSRF-safe execution, allow-list, logging, metering | Verified (HTTP target mocked) |
| Conversation engine (RAG + tool loop + memory + retries/fallback) and `/agents/:id/chat` | Verified with mocked LLM |
| Post-call intelligence (structured analysis, memory update) | Verified with mocked LLM |
| Plans, entitlements, trial/grace/hard caps, concurrency limit | Verified |
| Usage metering (idempotent, race-free), gauges (storage, concurrency, API requests), phone charges, alerts | Verified |
| Credits (Checkout purchase, grant, atomic consumption) and overage invoicing at renewal (credits first) | Verified: real DB + the real Stripe SDK against **stripe-mock** (request parameters validated by Stripe's OpenAPI spec); never run against real Stripe |
| Stripe webhooks (real signature verification, idempotency, subscription/invoice lifecycle incl. grace period and cancellation) and reconciliation | Verified on real MySQL with signed payloads |
| Outgoing webhooks (signed, durable, retried), Slack integration | Verified (delivery mocked) |
| Admin: org list/suspend/credits, provider+queue health, webhook-event retry, reconcile | Verified (health probes hit real URLs only when configured) |
| BullMQ workers/queues (ingestion, post-call, retries/backoff, jobId dedupe), daily maintenance | Verified on real Redis; the repeatable cron schedules themselves were not observed firing |
| S3 storage driver | Verified against s3rver (S3 API emulator); not against AWS/R2/MinIO |
| Docker image / compose, CI workflow | Written, **never executed** (the same services were run natively in development) |
| Migrations | **Not committed** — run `npm run prisma:migrate:init` once (see below) |

## Bugs found by the real-infrastructure tests (all fixed)
Usage events lost under concurrency; webhook double-processing on concurrent redelivery; overage replay re-billing credited amounts; post-call analysis failing on a non-existent relation include; knowledge-base id not ownership-checked on search/evaluate. `npm run check:prisma` now also rejects unknown relation names in `include`.

## Known limitations
- **No committed Prisma migration.** The schema validates with `prisma validate` and works with the real DDL derived from it (`npm run db:ddl`), but Prisma's own migration SQL could not be generated in the authoring sandbox. Generate and commit it on first run. `scripts/dmmf-ddl.mjs` is a development helper, not a substitute.
- Vapi, the real LLM/embedding providers, real Stripe, AWS-style S3 and a production SMTP provider have not been exercised. Expect small adjustments on first contact (`npm run test:live` covers Vapi, embeddings, Qdrant, LLM).
- Phone numbers are created without an `assistantId` on purpose: Vapi asks this server per inbound call, which is how entitlement checks and caller memory are applied. `assistant-request` has a hard ~7.5 s provider timeout; keep the DB close.
- Live-call tool/knowledge calls run synchronously inside the webhook request; a slow tool endpoint (8 s cap) can delay speech.
- The billing period for overage is Stripe's invoice period; included minutes come from the plan active at renewal.
- Idempotency-Key replay and API metering need Redis and fail open when it is down.
- Customer/order/appointment/lead/ticket tools call **your** HTTPS endpoints (configured per org, SSRF-checked); there is no built-in CRM.
- Only Slack is implemented as a named integration; other providers are intentionally absent.

## CRM, Google Calendar, missed-call text-back
See [docs/CRM_CALENDAR_MISSED_CALL.md](docs/CRM_CALENDAR_MISSED_CALL.md).
