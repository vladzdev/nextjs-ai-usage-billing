# Next.js AI Usage Billing — Reference Project

TypeScript and PostgreSQL reference implementation for integer credit pricing, AI SDK usage normalization, reservations, idempotency, settlement, and reconciliation boundaries.

This is **not** a complete Next.js application or hosted billing service. Authentication, provider calls, durable response storage, and application-specific repositories and reconciliation workers remain integration points for the consuming SaaS.

## Project structure

```text
src/
  billing/
    pricing.ts
    postgres-store.ts
  index.ts
db/
  schema.sql
tests/
  pricing.smoke.ts
  postgres.integration.mjs
  postgres-store.integration.mjs
examples/
  nextjs-route/
    app/api/generate/route.ts
    package.json
    package-lock.json (generated in CI and uploaded as an artifact)
    tsconfig.json
    streaming-callback-typecheck.ts
.github/
  workflows/
    postgres-verification.yml
docker-compose.yml
package.json
package-lock.json
tsconfig.json
```

## Requirements

- Node.js 26.14.0 or newer
- Docker Engine with Compose
- PostgreSQL 19 (provided by the local Compose file)

## Run locally

Start the disposable PostgreSQL database, install locked dependencies, and run the full suite:

```sh
docker compose up -d --wait
npm ci
npm run verify
npm install --prefix examples/nextjs-route --no-audit --no-fund
examples/nextjs-route/node_modules/.bin/tsc --project examples/nextjs-route/tsconfig.json
```

The default database URL is `postgresql://billing:billing@127.0.0.1:55432/billing_test`. Override it with `DATABASE_URL` if required.

Stop and remove the disposable database:

```sh
docker compose down -v
```

**Warning:** the integration harness drops and recreates its example billing tables. Never point it at a database containing application data.

## Verification

- Strict TypeScript type-check and build using the pinned TypeScript compiler.
- JavaScript syntax check for the PostgreSQL integration harness.
- 23 pricing and usage-normalization assertions.
- A PostgreSQL store adapter for idempotent reservation, durable pre-dispatch attempts, result persistence, settlement recovery, proven non-dispatch release, and reconciliation.
- 14 PostgreSQL 19 integration scenarios using independent sessions, including reservation and settlement races, idempotency, period quotas, provider-outcome reconciliation, usage overruns, tenant constraints, repeatable schema setup, append-only ledger (including TRUNCATE), unique customer usage debits, refunds, and duplicate payment events.
- A separate adapter-level PostgreSQL test covering request replay, per-attempt price snapshots, durable result recovery, stale-request discovery, non-dispatch proof, request-first lock ordering, and underfunded outstanding reservations.
- A compile-only Next.js 16.5.0 / Vercel AI SDK 7.1.0 Route Handler fixture checked against the real framework and SDK types.
- A second compile-only fixture for AI SDK 7.1 streaming callbacks: `prepareStep`, `onStepEnd`, `onStepError`, `onAbort`, `onEnd`, and `streamRetries`.

GitHub Actions runs the same checks on pushes to `main`, pull requests, and manual dispatches.

The repository contains code, SQL, tests, dependencies, local database configuration, and CI only. Article text, publication notes, and editorial assets are distributed separately.
