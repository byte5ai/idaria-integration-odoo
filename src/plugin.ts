import type { PluginActionStatus, PluginConnectionVerdict, PluginContext } from '@idaria/plugin-api';

import {
  createAuthStatusReporter,
  verifyOdooConnection,
} from './connectionStatus.js';

import {
  readBoolean,
  readEnum,
  readPositiveInt,
  readPositiveNumber,
  readString,
} from './configValues.js';
import { hrPluginOnlyService, odooCacheService, odooClientService, type RestrictedOdooClient } from './hrServiceAccess.js';
import { NorthDataClient } from './northDataClient.js';
import { NorthDataIngest } from './northDataIngest.js';
import { NorthDataResponseCache } from './northDataResponseCache.js';
import { OdooClient } from './odooClient.js';
import { OdooEntitySync } from './odooEntitySync.js';
import { OdooResponseCache } from './odooResponseCache.js';
import { readOdooConnectionSettings } from './odooSettings.js';
import { OpenRegisterClient } from './openRegisterClient.js';
import {
  ENTITY_SYNC_REQUESTS_PER_MINUTE,
  INSECURE_TLS_RETIRED_WARNING,
  odooFetchFromContext,
  withMinInterval,
} from './odooHttp.js';
import { OpenRegisterIngest } from './openRegisterIngest.js';
import type { CompanyEnrichmentProvider } from './companyEnrichment.js';
import type {
  EntityRefBus,
  KnowledgeGraph,
  KnowledgeGraphLookup,
  LocalSubAgentTool,
} from './kernel-types.js';
import {
  EnrichCompanyTool,
  enrichCompanyToolSpec,
} from './northDataEnrichTool.js';
import { createOdooExecuteTool } from './odooToolkit.js';
import {
  buildOdooAgentToolkit,
  ODOO_AGENT_TOOLKIT_SERVICE_NAMES,
  type OdooAgentToolkit,
} from './agentToolkit.js';
import {
  ODOO_DESCRIBE_PROMPT_DOC,
  ODOO_QUERY_PII_FIELDS,
  ODOO_QUERY_PROMPT_DOC,
  ODOO_VERSION_PROMPT_DOC,
  createOdooDescribeHandler,
  createOdooQueryHandler,
  createOdooVersionHandler,
  odooDescribeToolSpec,
  odooQueryToolSpec,
  odooVersionToolSpec,
} from './odooReadTools.js';
import {
  createOdooSchemaService,
  ODOO_SCHEMA_SERVICE_NAME,
  type OdooSchemaService,
} from './odooSchema.js';
import type { OdooReadToolDeps } from './odooReadTools.js';
import {
  AccountingExclusions,
  HR_RIGHTS_NOTICE,
  PAYROLL_SETUP_KEYS,
  parsePayrollSettings,
  payrollSetupNotice,
} from './accountingExclusions.js';
import type { CrmTurnContextSource } from './crm/crmCallContext.js';
import { CrmDraftStore } from './crm/crmDrafts.js';
import { CRM_SETUP_KEYS, readCrmWritesEnabled, readOdooCrmConnectionSettings } from './crm/crmSettings.js';
import {
  buildOdooCrmToolkit,
  isSameOdooDatabase,
  NO_ENTITY_REFS,
  type OdooCrmAgentToolkit,
} from './crm/crmToolkit.js';
import { parseWriteHosts } from './crm/crmWriteGuard.js';

/**
 * @idaria/integration-odoo — plugin entry point.
 *
 * `kind: integration`. Exposes two things to the kernel on activate():
 *   - `odoo.client`    OdooClient (JSON-RPC wrapper, UID-cached, maxBytes-capped)
 *   - `odoo.cache`     OdooResponseCache (5-min TTL, per-process)
 *
 * Required config (via `ctx.config`):
 *   - `odoo_url`     base URL of the Odoo instance
 *   - `odoo_login`   technical-user e-mail for JSON-RPC auth
 * Optional config:
 *   - `odoo_db`      database name; empty = first one Odoo lists
 *   - `odoo_proxy_max_bytes` default 500000 — caps response payload size
 *   - `odoo_insecure_tls`    retired (#10): no effect, logs a warning
 *
 * Required secret (via `ctx.secrets`):
 *   - `odoo_api_key`  rotated via Odoo → Profil → Accountsicherheit
 *
 * Consumers (Odoo-Accounting + Odoo-HR helpers, OdooEntitySync in the
 * kernel) reach the services via
 *   ctx.services.get<OdooClient>('odoo.client')
 *   ctx.services.get<OdooResponseCache>('odoo.cache')
 * (or, at kernel level, serviceRegistry.get<...>).
 *
 * The `odoo.enrich` (CompanyEnrichmentProvider bundling OpenRegister /
 * NorthData) + the `enrich_company` native tool stay kernel-owned in this
 * commit and migrate into this plugin in phase-2.2-iii. `OdooEntitySync`
 * stays kernel-constructed in this commit and migrates onto
 * `ctx.jobs.register` in phase-2.2-iv.
 */

export const ODOO_CLIENT_SERVICE_NAME = 'odoo.client';
export const ODOO_CACHE_SERVICE_NAME = 'odoo.cache';
export const ODOO_ENRICH_SERVICE_NAME = 'odoo.enrich';
export { ODOO_SCHEMA_SERVICE_NAME };
// Phase 5B M3+M4: the accounting + HR helpers were extracted from the
// kernel into their own packages (`@idaria/agent-odoo-accounting`,
// `@idaria/agent-odoo-hr`) and consume their `odoo_execute` scope-locked
// tool through these services. Without them published, the capability
// plugins fail to activate with "required service ... not published".
export const ODOO_EXECUTE_TOOL_ACCOUNTING_SERVICE_NAME =
  'odoo.executeTool.accounting';
export const ODOO_EXECUTE_TOOL_HR_SERVICE_NAME = 'odoo.executeTool.hr';

const KNOWLEDGE_GRAPH_SERVICE_NAME = 'knowledgeGraph';
const ENTITY_REF_BUS_SERVICE_NAME = 'entityRefBus';
/** Kernel turn scope (`optional_requires: turnContext@1`): turn id, the
 *  unattended mark and the call context for the CRM drafts (ADR 0421). */
const TURN_CONTEXT_SERVICE_NAME = 'turnContext';

/**
 * System-prompt text the agent runtime weaves into Claude's tool-list briefing
 * whenever `enrich_company` is active. Picked up via the NativeToolRegistry's
 * promptDoc channel (same seam `render_diagram` uses) — the agent runtime no
 * longer carries a hardcoded branch for this tool.
 */
const ENRICH_COMPANY_PROMPT_DOC =
  '\n- `enrich_company`: Handelsregister-Stammdaten, Geschäftsführer, Gesellschafter + Bonitäts-Einschätzung (Status, EK-Signale) zu einer konkreten deutschen Firma. Quelle variiert je nach Konfiguration (OpenRegister / NorthData). READ-ONLY; schreibt nur in den Wissensgraph, niemals nach Odoo. Bei Mehrdeutigkeit (mehrere Treffer) NICHT selbst eine auswählen — dem Nutzer die Kandidatenliste vorlegen und nach Präzisierung (Name+Stadt oder stabile ID) fragen.\n';

const FETCH_LEVELS = ['minimal', 'standard', 'full'] as const;

export interface OdooPluginHandle {
  close(): Promise<void>;
}

/**
 * idaria#1453 — optional connection probe, called by the kernel (plugin-api
 * >= 1.35.0) after every activation and from the administrator-triggered verify
 * endpoint. One fresh `common.authenticate`: accepted ⇒ `connected`;
 * `authenticate → false` / HTTP 401 ⇒ `rejected`; anything else ⇒
 * `inconclusive`. Never throws. Older hosts ignore the export.
 */
export async function verifyConnection(
  ctx: PluginContext,
): Promise<PluginConnectionVerdict> {
  return verifyOdooConnection(ctx);
}

export async function activate(ctx: PluginContext): Promise<OdooPluginHandle> {
  ctx.log('activating odoo integration');
  const warn = (message: string): void => {
    ctx.log(message);
  };

  const settings = await readOdooConnectionSettings(ctx, warn);
  const { url, db, login, maxBytes, insecureTls } = settings;

  // idaria#1453 — a key Odoo stops accepting while we run (revoked or
  // expired upstream) surfaces on the store badge + tool gate at the first
  // real call, instead of only as tool text in a chat turn.
  if (insecureTls) warn(INSECURE_TLS_RETIRED_WARNING);
  // #10 — every Odoo request goes through ctx.http (allow-list, egress check).
  // Payroll accounts and journals and private employee contacts are not part
  // of the accounting scope (`accountingExclusions.ts`). Without configured
  // codes they are recognised by name, and the plugin shows a setup notice.
  const payrollSettings = parsePayrollSettings({
    accounts: ctx.config.get<unknown>(PAYROLL_SETUP_KEYS.accounts),
    journals: ctx.config.get<unknown>(PAYROLL_SETUP_KEYS.journals),
  });
  // The notice follows the last lookup: configured codes that match nothing
  // in Odoo raise it as well (`onUnmatched`).
  let payrollNotice = payrollSetupNotice(payrollSettings);
  const showPayrollNotice = (next: PluginActionStatus | undefined): void => {
    if (JSON.stringify(next) === JSON.stringify(payrollNotice)) return;
    const had = payrollNotice !== undefined;
    payrollNotice = next;
    if (next) {
      warn(`[odoo] ${next.detail ?? ''}`);
      ctx.status?.report(next);
    } else if (had) {
      ctx.status?.report({ state: 'ok' });
    }
  };
  if (payrollNotice) {
    warn(`[odoo] ${payrollNotice.detail ?? ''}`);
    ctx.status?.report(payrollNotice);
  }
  const client = new OdooClient({
    ...settings,
    fetchImpl: odooFetchFromContext(ctx),
    authObserver: createAuthStatusReporter(ctx.status, () => payrollNotice),
  });
  const cache = new OdooResponseCache();
  let unmatchedCodes = { accounts: false, journals: false };
  let hrRightsMissing = false;
  const updatePayrollNotice = (): void =>
    showPayrollNotice(hrRightsMissing ? HR_RIGHTS_NOTICE : payrollSetupNotice(payrollSettings, unmatchedCodes));
  const accountingFilter = new AccountingExclusions({
    client,
    settings: payrollSettings,
    log: warn,
    onUnmatched: (unmatched) => {
      unmatchedCodes = unmatched;
      updatePayrollNotice();
    },
    onHrRights: (missing) => {
      hrRightsMissing = missing;
      updatePayrollNotice();
    },
  });

  // Phase 5B M3+M4: publish scope-locked `odoo_execute` LocalSubAgentTools
  // for the accounting + HR capability plugins. The factory bakes in the
  // scope (model + method whitelists) at construction time, so the
  // accounting agent literally cannot reach HR models from its toolkit.
  // entityRefBus is kernel-published; missing it means we're booting
  // against a too-old kernel that hasn't wired the bus yet.
  const entityRefBus = ctx.services.get<EntityRefBus>(
    ENTITY_REF_BUS_SERVICE_NAME,
  );
  if (!entityRefBus) {
    throw new Error(
      `[odoo] requires '${ENTITY_REF_BUS_SERVICE_NAME}' service (kernel must publish before plugin activation)`,
    );
  }
  // ADR 0424 — HR records only for the HR plugin; every other consumer gets
  // a read-only facade over the accounting scope and a cache of its own
  // (`hrServiceAccess.ts`).
  const disposeClient = ctx.services.provide<OdooClient | RestrictedOdooClient>(
    ODOO_CLIENT_SERVICE_NAME,
    odooClientService(client, { entityRefBus, accountingFilter }),
  );
  const disposeCache = ctx.services.provide<OdooResponseCache>(
    ODOO_CACHE_SERVICE_NAME,
    odooCacheService(),
  );
  const accountingExecuteTool = createOdooExecuteTool('accounting', {
    client,
    entityRefBus,
    responseCache: cache,
    accountingFilter,
  });
  const hrExecuteTool = createOdooExecuteTool('hr', {
    client,
    entityRefBus,
    responseCache: cache,
  });
  const disposeAccountingExecute = ctx.services.provide<LocalSubAgentTool>(
    ODOO_EXECUTE_TOOL_ACCOUNTING_SERVICE_NAME,
    accountingExecuteTool,
  );
  const disposeHrExecute = ctx.services.provide<LocalSubAgentTool | undefined>(
    ODOO_EXECUTE_TOOL_HR_SERVICE_NAME,
    hrPluginOnlyService(hrExecuteTool),
  );

  // Phase 6: publish the fully-assembled per-scope agent toolkits
  // (`query_graph` + `odoo_execute`) so the @idaria/agent-odoo-{hr,accounting}
  // plugins become thin consumers instead of each re-building the graph-lookup
  // tool + service-wiring boilerplate. `knowledgeGraph` is guaranteed present
  // by this plugin's manifest `requires`. If it is somehow absent we skip
  // publishing — the agent's own service null-check then fails activation with
  // the same "required service not published" error as before.
  let disposeAccountingToolkit: (() => void) | undefined;
  let disposeHrToolkit: (() => void) | undefined;
  const graphForToolkit = ctx.services.get<KnowledgeGraphLookup>(
    KNOWLEDGE_GRAPH_SERVICE_NAME,
  );
  if (graphForToolkit) {
    disposeAccountingToolkit = ctx.services.provide<OdooAgentToolkit>(
      ODOO_AGENT_TOOLKIT_SERVICE_NAMES.accounting,
      buildOdooAgentToolkit('accounting', {
        executeTool: accountingExecuteTool,
        graph: graphForToolkit,
      }),
    );
    disposeHrToolkit = ctx.services.provide<OdooAgentToolkit | undefined>(
      ODOO_AGENT_TOOLKIT_SERVICE_NAMES.hr,
      hrPluginOnlyService(buildOdooAgentToolkit('hr', { executeTool: hrExecuteTool, graph: graphForToolkit })),
    );
  } else {
    ctx.log(
      "[odoo] knowledgeGraph absent — '%s' / '%s' NOT published; odoo capability plugins will fail to activate (expected without KG)"
        .replace('%s', ODOO_AGENT_TOOLKIT_SERVICE_NAMES.accounting)
        .replace('%s', ODOO_AGENT_TOOLKIT_SERVICE_NAMES.hr),
    );
  }

  // Generic read-only native tools (agent-level). `odoo_version` is
  // always on (metadata-only). `odoo_query` / `odoo_describe` are opt-in via
  // `odoo_generic_read_enabled` — they widen Odoo reads beyond the accounting
  // helper boundary, route through executeOdoo so the model whitelist
  // stays in force, and read no HR model (`GENERIC_READ_SCOPES`).
  const readToolDeps = { client, entityRefBus, responseCache: cache, accountingFilter };
  const disposeVersionTool = ctx.tools.register(
    odooVersionToolSpec,
    createOdooVersionHandler(readToolDeps),
    { promptDoc: ODOO_VERSION_PROMPT_DOC },
  );
  let disposeQueryTool: (() => void) | undefined;
  let disposeDescribeTool: (() => void) | undefined;
  const genericReadEnabled = readBoolean(
    'odoo_generic_read_enabled',
    ctx.config.get<unknown>('odoo_generic_read_enabled'),
    false,
    warn,
  );
  if (genericReadEnabled) {
    disposeQueryTool = ctx.tools.register(
      odooQueryToolSpec,
      createOdooQueryHandler(readToolDeps),
      // Issue #22: the person fields of the records, from the same source as
      // `odoo_execute`; the shield masks them whatever an administrator entry says.
      { promptDoc: ODOO_QUERY_PROMPT_DOC, piiFields: ODOO_QUERY_PII_FIELDS },
    );
    disposeDescribeTool = ctx.tools.register(
      odooDescribeToolSpec,
      createOdooDescribeHandler(readToolDeps),
      { promptDoc: ODOO_DESCRIBE_PROMPT_DOC },
    );
  }

  // ADR 0421 — the CRM scope runs over a second, optional connection. Without
  // it there are no CRM tools and no `crm` models in the schema.
  const crm = await activateCrm(ctx, { url, db, maxBytes, entityRefBus }, warn);

  // `odoo.schema@1` — whitelist + fields_get (with `relation`) for kernel
  // consumers that need the schema before a chat touched a model (idaria
  // field classification). Same whitelist + red-line stripping as the tools.
  const disposeSchema = ctx.services.provide<OdooSchemaService>(
    ODOO_SCHEMA_SERVICE_NAME,
    createOdooSchemaService({
      ...readToolDeps,
      genericReadEnabled,
      ...(crm ? { crm: crm.readDeps } : {}),
    }),
  );

  ctx.log(
    `[odoo] ready (url=${url}, db=${db ?? '(first listed)'}, login=${login}, maxBytes=${String(maxBytes)}, insecureTls=${String(insecureTls)}) — services '${ODOO_CLIENT_SERVICE_NAME}' + '${ODOO_CACHE_SERVICE_NAME}' + '${ODOO_EXECUTE_TOOL_ACCOUNTING_SERVICE_NAME}' + '${ODOO_EXECUTE_TOOL_HR_SERVICE_NAME}' + '${ODOO_SCHEMA_SERVICE_NAME}' published; tools: odoo_version${genericReadEnabled ? ' + odoo_query + odoo_describe' : ' (generic read disabled)'}`,
  );

  // --- enrich_company provider + tool ---------------------------------------
  // OpenRegister wins when both providers are enabled; NorthData stays as
  // Plan-B. When neither is enabled, the tool simply stays unregistered —
  // the agent runtime's native-tool registry drops it from both dispatch and
  // prompt-list automatically. Reaching the kernel-owned KnowledgeGraph via
  // `ctx.services.get('knowledgeGraph')` is a pre-S+8 bridge (kernel pushes
  // itself into ServiceRegistry at boot); once the KG extraction lands, this
  // plugin's manifest gains `requires: ["knowledgeGraph@^1"]`.
  const openRegisterEnabled = readBoolean(
    'openregister_enabled',
    ctx.config.get<unknown>('openregister_enabled'),
    false,
    warn,
  );
  const openRegisterApiKey = openRegisterEnabled
    ? await ctx.secrets.get('openregister_api_key')
    : undefined;
  const northDataEnabled = readBoolean(
    'northdata_enabled',
    ctx.config.get<unknown>('northdata_enabled'),
    false,
    warn,
  );
  const northDataApiKey = northDataEnabled
    ? await ctx.secrets.get('northdata_api_key')
    : undefined;

  let enrichProvider: CompanyEnrichmentProvider | undefined;
  let enrichLabel = '';
  let disposeEnrichService: (() => void) | undefined;
  let disposeEnrichTool: (() => void) | undefined;

  if (openRegisterEnabled && openRegisterApiKey) {
    const orBaseUrl = readString(
      ctx.config.get<unknown>('openregister_base_url'),
      'https://api.openregister.de',
    );
    const orRps = readPositiveNumber(
      'openregister_rate_limit_rps',
      ctx.config.get<unknown>('openregister_rate_limit_rps'),
      2,
      warn,
    );
    const orMaxBytes = readPositiveInt(
      'openregister_max_bytes',
      ctx.config.get<unknown>('openregister_max_bytes'),
      500_000,
      warn,
    );
    const orCacheTtlDays = readPositiveInt(
      'openregister_cache_ttl_days',
      ctx.config.get<unknown>('openregister_cache_ttl_days'),
      30,
      warn,
    );
    const orFetchLevel = readEnum(
      'openregister_fetch_level',
      ctx.config.get<unknown>('openregister_fetch_level'),
      FETCH_LEVELS,
      'standard',
      warn,
    );
    const orClient = new OpenRegisterClient({
      apiKey: openRegisterApiKey,
      baseUrl: orBaseUrl,
      maxBytes: orMaxBytes,
      minIntervalMs: orRps > 0 ? Math.ceil(1000 / orRps) : 0,
      fetchImpl: odooFetchFromContext(ctx),
    });
    const orCache = new NorthDataResponseCache({
      ttlMs: orCacheTtlDays * 24 * 60 * 60 * 1000,
    });
    const graph = ctx.services.get<KnowledgeGraph>(KNOWLEDGE_GRAPH_SERVICE_NAME);
    if (!graph) {
      throw new Error(
        `[odoo] enrich_company requires '${KNOWLEDGE_GRAPH_SERVICE_NAME}' service (kernel must publish before plugin activation)`,
      );
    }
    enrichProvider = new OpenRegisterIngest({
      client: orClient,
      graph,
      cache: orCache,
      fetchLevel: orFetchLevel,
      log: (msg) => {
        console.error(msg);
      },
    });
    enrichLabel = `openregister(fetch=${orFetchLevel}, rate=${String(orRps)}rps, ttl=${String(orCacheTtlDays)}d)`;
  } else if (northDataEnabled && northDataApiKey) {
    const ndBaseUrl = readString(
      ctx.config.get<unknown>('northdata_base_url'),
      'https://www.northdata.com/_api',
    );
    const ndRps = readPositiveNumber(
      'northdata_rate_limit_rps',
      ctx.config.get<unknown>('northdata_rate_limit_rps'),
      2,
      warn,
    );
    const ndMaxBytes = readPositiveInt(
      'northdata_max_bytes',
      ctx.config.get<unknown>('northdata_max_bytes'),
      500_000,
      warn,
    );
    const ndCacheTtlDays = readPositiveInt(
      'northdata_cache_ttl_days',
      ctx.config.get<unknown>('northdata_cache_ttl_days'),
      30,
      warn,
    );
    const ndClient = new NorthDataClient({
      apiKey: northDataApiKey,
      baseUrl: ndBaseUrl,
      maxBytes: ndMaxBytes,
      minIntervalMs: ndRps > 0 ? Math.ceil(1000 / ndRps) : 0,
      fetchImpl: odooFetchFromContext(ctx),
    });
    const ndCache = new NorthDataResponseCache({
      ttlMs: ndCacheTtlDays * 24 * 60 * 60 * 1000,
    });
    const graph = ctx.services.get<KnowledgeGraph>(KNOWLEDGE_GRAPH_SERVICE_NAME);
    if (!graph) {
      throw new Error(
        `[odoo] enrich_company requires '${KNOWLEDGE_GRAPH_SERVICE_NAME}' service (kernel must publish before plugin activation)`,
      );
    }
    enrichProvider = new NorthDataIngest({
      client: ndClient,
      graph,
      cache: ndCache,
      log: (msg) => {
        console.error(msg);
      },
    });
    enrichLabel = `northdata(rate=${String(ndRps)}rps, ttl=${String(ndCacheTtlDays)}d)`;
  }

  if (enrichProvider) {
    disposeEnrichService = ctx.services.provide<CompanyEnrichmentProvider>(
      ODOO_ENRICH_SERVICE_NAME,
      enrichProvider,
    );
    const tool = new EnrichCompanyTool(enrichProvider);
    disposeEnrichTool = ctx.tools.register(
      enrichCompanyToolSpec,
      (input) => tool.handle(input),
      { promptDoc: ENRICH_COMPANY_PROMPT_DOC },
    );
    ctx.log(
      `[odoo] enrich_company tool ready (${enrichLabel}) — service '${ODOO_ENRICH_SERVICE_NAME}' published, tool contributed`,
    );
  } else {
    ctx.log(
      '[odoo] enrich_company DISABLED (set openregister_enabled+openregister_api_key or northdata_enabled+northdata_api_key)',
    );
  }

  // --- Background entity-sync job ------------------------------------------
  // First consumer of the S+3.5 JobScheduler platform. Replaces the kernel's
  // prior setTimeout+setInterval pair: the scheduler owns the interval tick
  // + singleton-lock (overlap: 'skip'); the plugin's close() bulk-stops the
  // job via scheduler.stopForPlugin() — dispose here is the explicit handle.
  // Initial sync stays a fire-and-forget setTimeout so activate() returns
  // quickly; subsequent runs go through the scheduler.
  let disposeEntitySync: (() => void) | undefined;
  let initialSyncTimer: NodeJS.Timeout | undefined;
  const entitySyncEnabled = readBoolean(
    'odoo_entity_sync_enabled',
    ctx.config.get<unknown>('odoo_entity_sync_enabled'),
    false,
    warn,
  );
  if (entitySyncEnabled) {
    const graphForSync = ctx.services.get<KnowledgeGraph>(
      KNOWLEDGE_GRAPH_SERVICE_NAME,
    );
    if (!graphForSync) {
      throw new Error(
        `[odoo] odoo_entity_sync_enabled=true requires '${KNOWLEDGE_GRAPH_SERVICE_NAME}' service (kernel must publish before plugin activation)`,
      );
    }
    const intervalHours = readPositiveInt(
      'odoo_entity_sync_interval_hours',
      ctx.config.get<unknown>('odoo_entity_sync_interval_hours'),
      6,
      warn,
    );
    const pageSize = readPositiveInt(
      'odoo_entity_sync_page_size',
      ctx.config.get<unknown>('odoo_entity_sync_page_size'),
      100,
      warn,
    );
    const maxPerModel = readPositiveInt(
      'odoo_entity_sync_max_per_model',
      ctx.config.get<unknown>('odoo_entity_sync_max_per_model'),
      5000,
      warn,
    );
    // #10 — the sync gets its own client, paced below the shared ctx.http
    // budget, so a run does not starve chat tools and consumer plugins.
    const syncClient = new OdooClient({
      ...settings,
      fetchImpl: withMinInterval(
        odooFetchFromContext(ctx),
        Math.ceil(60_000 / ENTITY_SYNC_REQUESTS_PER_MINUTE),
      ),
      authObserver: createAuthStatusReporter(ctx.status, () => payrollNotice),
    });
    const sync = new OdooEntitySync({
      odoo: syncClient,
      exclusions: accountingFilter,
      graph: graphForSync,
      pageSize,
      maxPerModel,
      log: (msg) => {
        console.error(msg);
      },
    });
    const intervalMs = intervalHours * 60 * 60 * 1000;

    // Jittered initial run — fires up to 30s after activate() returns so a
    // restart-storm across machines doesn't all hit Odoo at once.
    const jitterMs = Math.floor(Math.random() * 30_000);
    initialSyncTimer = setTimeout(() => {
      void sync.syncAll().catch((err: unknown) => {
        console.error(
          '[odoo-sync] initial sync failed:',
          err instanceof Error ? err.message : err,
        );
      });
    }, jitterMs);
    initialSyncTimer.unref?.();

    disposeEntitySync = ctx.jobs.register(
      {
        name: 'entity-sync',
        schedule: { intervalMs },
        timeoutMs: 10 * 60 * 1000,
        overlap: 'skip',
      },
      async (_signal) => {
        await sync.syncAll();
      },
    );
    ctx.log(
      `[odoo] entity-sync job registered (every ${String(intervalHours)}h, page=${String(pageSize)}, cap=${String(maxPerModel)})`,
    );
  }

  return {
    async close(): Promise<void> {
      ctx.log('deactivating odoo integration');
      if (initialSyncTimer !== undefined) clearTimeout(initialSyncTimer);
      disposeEntitySync?.();
      disposeQueryTool?.();
      disposeDescribeTool?.();
      disposeSchema();
      crm?.dispose();
      disposeVersionTool();
      disposeHrToolkit?.();
      disposeAccountingToolkit?.();
      disposeEnrichTool?.();
      disposeEnrichService?.();
      disposeHrExecute();
      disposeAccountingExecute();
      disposeClient();
      disposeCache();
    },
  };
}

/**
 * ADR 0421 — read the CRM connection and publish `odoo.agentToolkit.crm`.
 * Returns `undefined` (nothing published) when the connection is not
 * configured. The write tools are part of the toolkit only when
 * `odoo_crm_writes_enabled` is on and the write-target guard passes now; both
 * are checked again on every call.
 */
async function activateCrm(
  ctx: PluginContext,
  main: { url: string; db: string | undefined; maxBytes: number; entityRefBus: EntityRefBus },
  warn: (message: string) => void,
): Promise<{ readDeps: OdooReadToolDeps; dispose: () => void } | undefined> {
  const settings = await readOdooCrmConnectionSettings(ctx, main.maxBytes, warn);
  if (!settings) {
    ctx.log(`[odoo-crm] no CRM connection (${CRM_SETUP_KEYS.url}) — '${ODOO_AGENT_TOOLKIT_SERVICE_NAMES.crm}' not published`);
    return undefined;
  }
  const client = new OdooClient({ ...settings, fetchImpl: odooFetchFromContext(ctx) });
  // Entity refs name ids in the `odoo` system, which the entity sync fills
  // from the MAIN database. Ids of another database must not join it.
  const sameDatabase = isSameOdooDatabase(main, settings);
  const readDeps: OdooReadToolDeps = {
    client,
    entityRefBus: sameDatabase ? main.entityRefBus : NO_ENTITY_REFS,
    responseCache: new OdooResponseCache(),
  };
  // Untyped on purpose: a raw kernel bridge without an SDK contract, read
  // only through `readTurnScope` (fail closed on any unexpected shape).
  const turns: CrmTurnContextSource = ctx.services.getOptional<unknown>(TURN_CONTEXT_SERVICE_NAME);
  const drafts = new CrmDraftStore(Date.now, (draft) => {
    ctx.log(`[odoo-crm] write expired op=${draft.kind === 'opportunity' ? 'create_opportunity' : 'post_note'} (unused draft dropped)`);
  });
  const toolkit: OdooCrmAgentToolkit = buildOdooCrmToolkit(readDeps, {
    drafts,
    turns,
    live: () => ({
      writesEnabled: readCrmWritesEnabled(ctx),
      writeHosts: ctx.config.get<unknown>(CRM_SETUP_KEYS.writeHosts),
      crmUrl: readString(ctx.config.get<unknown>(CRM_SETUP_KEYS.url), '').trim() || undefined,
      mainUrl: readString(ctx.config.get<unknown>('odoo_url'), '').trim() || undefined,
    }),
    activationCrmUrl: settings.url,
    writeConnection: {
      fetchImpl: odooFetchFromContext(ctx),
      login: settings.login,
      apiKey: settings.apiKey,
      maxBytes: settings.maxBytes,
    },
    log: (msg) => {
      ctx.log(msg);
    },
  });
  // An entry that is not a plain host[:port] never allows a write; say so
  // instead of dropping it silently.
  const { invalid } = parseWriteHosts(ctx.config.get<unknown>(CRM_SETUP_KEYS.writeHosts));
  if (invalid.length > 0) {
    warn(
      `[odoo-crm] ${CRM_SETUP_KEYS.writeHosts}: ${String(invalid.length)} entr${invalid.length === 1 ? 'y is' : 'ies are'} not an exact host[:port] and allow no write: ${invalid.map((e) => JSON.stringify(e.slice(0, 80))).join(', ')}`,
    );
  }
  const dispose = ctx.services.provide<OdooCrmAgentToolkit>(ODOO_AGENT_TOOLKIT_SERVICE_NAMES.crm, toolkit);
  ctx.log(
    `[odoo-crm] '${ODOO_AGENT_TOOLKIT_SERVICE_NAMES.crm}' published (login=${settings.login}, same database as main=${String(sameDatabase)}, turnContext=${turns ? 'yes' : 'no'}, write tools=${toolkit.writesOffered ? 'offered' : 'not offered'})`,
  );
  return { readDeps, dispose };
}
