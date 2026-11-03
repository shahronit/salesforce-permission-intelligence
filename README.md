# Salesforce Permission Intelligence Agent

Local, single-operator web application for read-only Salesforce permission audits. It verifies organization identity, extracts permission metadata, proposes business personas, assesses effective access with explicit limitations, compares environments, and generates Excel, CSV, and ZIP reports.

The application never creates, updates, assigns, or deletes Salesforce permissions or metadata.

## Requirements

- Node.js 20.11 or later
- Salesforce CLI (`sf`) authenticated to the orgs you want to audit
- Optional: Salesforce DX MCP (`@salesforce/mcp@0.30.15`) for org checks and smaller SOQL queries

## Quick start

```bash
npm install
npm run dev
```

Open http://127.0.0.1:5173. The API listens on http://127.0.0.1:4317.

1. Open **Connect Salesforce**.
2. Add your CLI alias (for example `tnsiSandbox`). The intended label is only a hint.
3. Click **Connect with Salesforce**. The app queries `Organization` and classifies Production vs Sandbox from `IsSandbox`.
4. Open **Pull permissions** and start a read-only pull.

There is no SPI operator password for local use. Salesforce login is the real sign-in. To lock a hosted site, set `SPI_OPERATOR_PASSWORD` (at least 8 characters).

To authenticate Production:

```bash
sf org login web -a tnsiProd
```

Then add `tnsiProd` as an environment and test it. Do not treat an alias named Production as proof of a production org.

## Architecture

- `apps/web` — React, TypeScript, Tailwind, Vite
- `apps/server` — Fastify, SQLite (`better-sqlite3`), ExcelJS
- `packages/shared` — Zod contracts, categories, data dictionary

Salesforce access goes through `ReadOnlySalesforceGateway`:

- **MCP** (`@salesforce/mcp@0.30.15`) for `list_all_orgs`, `get_username`, `run_soql_query`, and `retrieve_metadata` when those tools are available
- **Direct APIs** via `@salesforce/core` for Bulk API 2.0 (`FieldPermissions`, `SetupEntityAccess`), Tooling API (OWD), and Metadata API (record types, sharing rules, restriction rules)

Every extracted row stores `source_channel` and `extraction_status`. Missing data is never written as `FALSE`.

## Security

- Local development binds to `127.0.0.1`. On Render it listens on `0.0.0.0` and `PORT`.
- Local use has no SPI password. On a public host, set `SPI_OPERATOR_PASSWORD` (at least 8 characters) to show a lock screen. If it is empty, the site opens without that extra password.
- Session cookie is `httpOnly` and `SameSite=strict`, and `Secure` when Render sets `RENDER=true`
- Mutating API calls require an `X-SPI-CSRF` header
- Tokens stay in the Salesforce CLI auth store and are never returned to the browser
- CSV cells that look like spreadsheet formulas are prefixed with `'`
- File downloads require a session and a verified file record

## Scripts

| Command | Purpose |
|---|---|
| `npm run dev` | Vite UI + API with live reload |
| `npm run build` / `npm start` | Production build served by Fastify |
| `npm test` | Unit and integration tests (fixture Salesforce gateway) |
| `npm run test:e2e` | Playwright against the fixture gateway |
| `npm run verify:live -- --alias tnsiSandbox` | Real org/MCP check. This is the only command that proves a live Salesforce connection. |

Fixture tests never count as live Salesforce integration.

## MCP end of life

`@salesforce/mcp` reaches end of life on 2 November 2026. The API adapter can retrieve every category without MCP. After that date, set `SPI_GATEWAY=hybrid` (default) and leave MCP unregistered; the capability page will record the gap.

## Data location

SQLite and generated reports are written to `data/` (gitignored). Interrupted runs are marked `Interrupted` on the next start and keep partial results.

## Deploy on Render

`render.yaml` defines one Node web service and a 1 GB persistent disk mounted at `/var/data`. The disk keeps the SQLite database, reports, and Salesforce CLI auth files. The service plan is Starter because the free plan has no disk and sleeps after inactivity.

1. Push this repo to GitHub.
2. In Render, choose **New** → **Blueprint** and select the repo.
3. Optionally set `SPI_OPERATOR_PASSWORD` (at least 8 characters) to lock the site. If it is empty, the site opens with no extra password.
4. Open the service URL, then use **Connect Salesforce**. Render has no desktop, so the page shows a device-login link and code. Complete that login in your own browser.
5. Change `region` in `render.yaml` before the first deploy if Oregon is the wrong location. Region cannot be changed later.

The build installs Salesforce CLI into `.sf-cli` (not committed). Auth files are linked from the persistent disk, with `SFDX_USE_GENERIC_UNIX_KEYCHAIN=true` so Linux does not look for a desktop keychain.
