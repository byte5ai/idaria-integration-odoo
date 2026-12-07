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
| Service surface | Publishes `odoo.client`, `odoo.cache`, `odoo.schema`, `odoo.enrich` to the service registry |

### Network and TLS

Every Odoo, OpenRegister and NorthData request goes through `ctx.http`:
the allow-list from `permissions.network.outbound`, the kernel's egress check
and a per-plugin request budget, which the clients wait out on
`HttpRateLimitError`. The plugin has no network dispatcher of its own (#10).

`odoo_insecure_tls` is retired and has no effect. To reach an Odoo with a
private-CA or self-signed certificate, add that certificate on the host with
`NODE_EXTRA_CA_CERTS`; verification stays on. **LOCAL USE ONLY:** never
disable TLS verification host-wide on a hosted instance. A per-plugin trust
option on `ctx.http` is proposed in byte5ai/idaria#2381.

This package is a pure integration layer — no user-facing setup beyond Odoo
connection credentials (see [`manifest.yaml`](manifest.yaml) for the full
field list).

## Build, typecheck & test

```bash
npm ci
npm run typecheck   # tsc --noEmit
npm run build        # tsc
npm test             # esbuild-transpile tests/ → node --test (needs the build)
npm run package      # out/<id>-<version>.zip
```

The build needs no idaria core checkout: `@idaria/plugin-api` comes from npm
as an exact devDependency (ADR 0405) and is a **peer dependency** at runtime,
provided by the idaria host, like `zod`. The `query_graph` sub-agent tool is a
local copy (`src/graphLookupTool.ts`) of the kernel's graph lookup, so the
plugin no longer depends on `@idaria/verifier`; the tests take their turn id
from a local helper (`tests/support/turnContext.ts`) instead of
`@idaria/orchestrator`.

`compat.core` in `manifest.yaml` starts at the exact `@idaria/plugin-api`
version in `devDependencies`; `npm run package` refuses to build a ZIP when
the two differ (ADR 0405 §8).

## License

MIT © byte5 GmbH — see [LICENSE](LICENSE).
