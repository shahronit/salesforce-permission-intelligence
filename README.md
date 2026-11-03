# Salesforce Permission Intelligence Agent

Local, single-operator web app for read-only Salesforce permission audits. It verifies the org, pulls permission metadata, checks or updates a spreadsheet, compares orgs, and downloads Excel, CSV, and ZIP files.

The app never creates, updates, assigns, or deletes Salesforce permissions or metadata.

## Requirements

- Node.js 20.11 or later (22.14 is what Render uses; see `.nvmrc`)
- Optional: Salesforce DX MCP (`@salesforce/mcp@0.30.15`) for org checks and smaller SOQL queries

You do **not** need a global Salesforce CLI. `npm run setup` installs the CLI with the rest of the app from `package-lock.json`.

On Windows, if `better-sqlite3` fails to install, install the Visual Studio C++ build tools and run `npm run setup` again.

## Clone and run

```bash
git clone https://github.com/shahronit/salesforce-permission-intelligence.git
cd salesforce-permission-intelligence
npm run setup
npm run dev
```

`npm run setup` runs `npm ci` from the lockfile so every workspace package, Salesforce CLI, and native modules such as `better-sqlite3` match what this repo expects.

Then open http://localhost:5173. The API listens on http://127.0.0.1:4317.

There is no SPI operator password for local use. Salesforce login is the real sign-in. To lock a hosted site, set `SPI_OPERATOR_PASSWORD` (at least 8 characters).

## Connect Salesforce

1. Open **Connect Salesforce**.
2. Enter an alias (for example `tnsiSandbox`) and whether you mean Production or Sandbox. That label is only a hint; the app classifies the org from `Organization.IsSandbox`.
3. Click **Connect with Salesforce**. The Salesforce login page should open in your browser right away. If it does not, click **Open Salesforce login**.
4. Sign in with a read-only user when you can. Finish in the browser, then return here.
5. Open **Pull permissions** and start a read-only pull.

Already signed in with Salesforce CLI on this machine? Use **Connect this org** in the list of CLI orgs instead of starting a new login.

Do not treat an alias named Production as proof of a production org.

## What the tabs do

Follow the sidebar in order:

1. **Home** — start here
2. **Connect Salesforce** — sign in to an org (read-only)
3. **Pull permissions** — choose who and what to include, then pull a snapshot
4. **Results** — open files from a finished pull
5. **Check a spreadsheet** — upload expected access; Match / Unmatch / Missing
6. **Update your matrix** — fill unmatched cells in the same Excel or CSV (sky blue in Excel)

Salesforce is never changed.

## Architecture

- `apps/web` — React, TypeScript, Tailwind, Vite
- `apps/server` — Fastify, SQLite (`better-sqlite3`), ExcelJS
- `packages/shared` — Zod contracts, categories, data dictionary

Salesforce access goes through `ReadOnlySalesforceGateway`:

- **MCP** (`@salesforce/mcp@0.30.15`) for `list_all_orgs`, `get_username`, `run_soql_query`, and `retrieve_metadata` when those tools are available
- **Direct APIs** via `@salesforce/core` for Bulk API 2.0 (`FieldPermissions`, `SetupEntityAccess`), Tooling API (OWD), and Metadata API (record types, sharing rules, restriction rules)

Org login uses the Salesforce web OAuth flow in this app (not a slow CLI boot). The bundled CLI is still used for hosted device login and as a fallback.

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
| `npm run setup` | Install every locked dependency, including Salesforce CLI |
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

`render.yaml` defines one Node web service and a 1 GB persistent disk mounted at `/var/data`. The disk keeps the SQLite database, reports, and Salesforce auth files. The service plan is Starter because the free plan has no disk and sleeps after inactivity.

1. Push this repo to GitHub.
2. In Render, choose **New** → **Blueprint** and select the repo.
3. Optionally set `SPI_OPERATOR_PASSWORD` (at least 8 characters) to lock the site. If it is empty, the site opens with no extra password.
4. Open the service URL, then use **Connect Salesforce**. Render has no desktop, so the page shows a device-login link and code. Complete that login in your own browser.
5. Change `region` in `render.yaml` before the first deploy if Oregon is the wrong location. Region cannot be changed later.

The build runs `npm ci`, which installs Salesforce CLI from this repo’s lockfile. Auth files are linked from the persistent disk, with `SFDX_USE_GENERIC_UNIX_KEYCHAIN=true` so Linux does not look for a desktop keychain.
