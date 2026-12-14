<div align="center">

# @idaria/integration-odoo

### Read-only Odoo JSON-RPC layer for idaria's agents, plus company-enrichment via OpenRegister / NorthData.

An **Odoo** integration for [idaria](https://github.com/byte5ai/idaria).
Publishes the `odoo.client`, `odoo.cache` and `odoo.enrich` services and
contributes the native `enrich_company` tool.

[![License: MIT](https://img.shields.io/badge/License-MIT-black.svg)](LICENSE)
[![TypeScript](https://img.shields.io/badge/built%20with-TypeScript-3178C6.svg?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)

</div>

---

## How it works

| Concern | Implementation |
|---|---|
| Odoo access | Read-only JSON-RPC client (`odooClient.ts`), toolkit factory (`odooToolkit.ts`) |
| Caching | `odooResponseCache.ts` |
| Entity sync | `odooEntitySync.ts`, `odooEntityExtractor.ts` |
| Company enrichment | NorthData + OpenRegister clients, fact mappers, ingest pipelines, `enrich_company` tool |
| Service surface | Publishes `odoo.client`, `odoo.cache`, `odoo.schema`, `odoo.enrich`, `odoo.agentToolkit.{accounting,hr}` to the service registry. HR records go to `@idaria/agent-odoo-hr` only: other consumers get `odoo.client` as a read-only facade over the accounting models (schema of HR models via `fields_get` stays), a cache of their own, and `undefined` for the HR toolkit services |
| Accounting scope | Payroll accounts and journals, timesheet lines, payments to and from employees and private employee contacts are not part of the accounting scope (`accountingExclusions.ts`); set `odoo_payroll_accounts` and `odoo_payroll_journals`; they are also recognised by name. Totals Odoo computes over all journal items (a partner's `credit` / `debit` / `total_*`, a cost centre's balance) are not readable there; sums come from `read_group`. On Odoo 16 and older the technical user needs read rights on employees; on every version accounting reads are refused (with a plugin notice) while employees' work contacts are not readable. On Odoo 17+, a contact that was an employee's private address before the upgrade is not recognised: clear its address, phone and e-mail, then merge it into the employee's work contact as an administrator (see the setup guide) |
| CRM (0.9.0, ADR 0421) | Optional second connection for a sales-only Odoo user; `odoo.agentToolkit.crm` with CRM reads and, opt-in, the preview/confirm write path (`src/crm/`). See [`INTEGRATION.md`](INTEGRATION.md) |

### Network and TLS

Every Odoo, OpenRegister and NorthData request goes through `ctx.http`:
the allow-list from `permissions.network.outbound`, the kernel's egress check
and a per-plugin request budget, which the clients wait out on
`HttpRateLimitError`. The plugin has no network dispatcher of its own (#10).

The budget is declared in the manifest
(`permissions.network.rate_limit_per_minute: 120`; the kernel default is 60,
its cap 600). The entity sync is paced at 40 of them per minute.

`odoo_insecure_tls` is retired, has no effect and goes away in the next
release. To reach an Odoo with a private-CA or self-signed certificate, open
the plugin in idaria Admin, section **TLS trust**, choose the Odoo host and
add the CA certificate (PEM) (ADR 0395). Verification stays on;
`NODE_EXTRA_CA_CERTS` for the whole kernel is no longer needed for this.

This package is a pure integration layer — no user-facing setup beyond the Odoo
connection's login and API key (see [`manifest.yaml`](manifest.yaml) for the full
field list).

## Build, typecheck & test

```bash
npm ci
npm run typecheck   # tsc --noEmit
npm run build        # tsc
npm test             # esbuild-transpile tests/ → node --test (needs the build)
npm run package      # out/<id>-<version>.zip
```

The build needs no idaria kernel checkout: `@idaria/plugin-api` comes from npm
as an exact devDependency (ADR 0405) and is a **peer dependency** at runtime,
provided by the idaria host, like `zod`. The `query_graph` helper tool is a
local copy (`src/graphLookupTool.ts`) of the kernel's graph lookup, so the
plugin no longer depends on `@idaria/fact-check` (then `@idaria/verifier`); the tests take their turn id
from a local helper (`tests/support/turnContext.ts`) instead of
`@idaria/orchestrator`.

`compat.core` in `manifest.yaml` starts at the exact `@idaria/plugin-api`
version in `devDependencies`; `npm run package` refuses to build a ZIP when
the two differ (ADR 0405 §8).

## License

MIT © byte5 GmbH — see [LICENSE](LICENSE).
