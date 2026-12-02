# Next.js AI Usage Billing — Reference Project

A small TypeScript and PostgreSQL reference project for the billing primitives discussed in the article: integer credit pricing, AI SDK usage normalization, reservations, idempotency, settlement, and reconciliation boundaries.

This is **not** a complete Next.js application or a hosted billing service. Authentication, provider calls, application-specific repositories, durable response storage, and reconciliation workers remain integration points for the consuming SaaS.

## Requirements

- Node.js 26.14.0 or newer
- Docker Engine with Compose
- PostgreSQL 19 (provided by the local Compose file)

## Project layout

```text
src/
  billing/
    pricing.ts
  index.ts
db/
  schema.sql
tests/
  pricing.smoke.ts
  postgres.integration.mjs
.github/
  workflows/
    postgres-verification.yml
docker-compose.yml
package.json
package-lock.json
tsconfig.json
```

## Run the checks

Start the disposable PostgreSQL instance:

```sh
docker compose up -d --wait
```

Install dependencies and run type checks, pricing tests, and PostgreSQL integration tests:

```sh
npm ci
npm run verify
```

The local connection string defaults to `postgresql://billing:billing@127.0.0.1:55432/billing_test`. Override it with `DATABASE_URL` when needed.

Stop and remove the local database:

```sh
docker compose down -v
```

## What is tested

- Integer microcredit pricing, maximum pre-call reservations, and provider-cost arithmetic.
- AI SDK input-cache token normalization and multi-step usage aggregation.
- Twelve PostgreSQL scenarios using independent sessions, including concurrent reservations and settlements, idempotency, period quotas, provider-outcome reconciliation, usage overruns, tenant constraints, refunds, and duplicate payment events.

The integration harness drops and recreates its example billing tables. **Never point it at a database containing application data.** Use a disposable test database only.

## CI

GitHub Actions runs the same verification against a PostgreSQL 19 service container on pushes to `main`, pull requests, and manual dispatches.

The repo contains code and test infrastructure only. Article text, publication notes, and editorial assets are distributed separately.
