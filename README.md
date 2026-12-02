# Usage Billing Verification

Code repository for validating AI usage pricing helpers and PostgreSQL billing invariants.

## Requirements

- Node.js 26.14.0 or newer
- PostgreSQL 19

## Run locally

Start the disposable PostgreSQL service:

```sh
docker compose -f verification/docker-compose.yml up -d --wait
```

Install the pinned dependencies and run both suites:

```sh
cd verification
npm ci
DATABASE_URL=postgresql://billing:billing@127.0.0.1:55432/billing_test npm run verify
```

The verification command runs the TypeScript pricing smoke tests, then the PostgreSQL integration harness. The database tests create and clean up their own test records. Use only a disposable test database.

GitHub Actions runs the same checks against PostgreSQL 19 on pushes to `main`, pull requests, and manual dispatches.
