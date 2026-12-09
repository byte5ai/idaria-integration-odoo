/**
 * Generic read-only Odoo native tools — the orchestrator-level counterpart to
 * the scope-locked `odoo_execute` sub-agent tool.
 *
 * Mirrors the Dynamics-365 integration's `dynamics_query` / `dynamics_describe`
 * convention: a small, model-agnostic read surface the top-level orchestrator
 * can call directly, without routing through a domain sub-agent.
 *
 *   - `odoo_query`    read records (search_read) from a whitelisted model
 *   - `odoo_describe` discover the schema (fields_get) or list allowed models
 *   - `odoo_version`  report the connected Odoo server version
 *
 * SAFETY: `odoo_query` / `odoo_describe` are config-gated (default OFF) because
 * exposing reads at orchestrator level widens the surface beyond the
 * accounting sub-agent boundary. They read the accounting scope only
 * (`GENERIC_READ_SCOPES`): HR models are refused, HR data is read through the
 * HR toolkit alone. When enabled, every call still routes through
 * `executeOdoo`, so the model whitelist, the read-only method whitelist, the
 * response cache and the accounting scope's refusal of personnel paths
 * (`employee_id.…` beyond the name, private and personnel fields) remain in
 * force. `odoo_version` leaks no business data and is always on.
 */

import { z } from 'zod';

import { FILTER_UNAVAILABLE_TEXT, type AccountingFilter } from './accountingExclusions.js';
import { OdooClientError, type OdooClient, type OdooServerVersion } from './odooClient.js';
import {
  ALLOWED_METHODS,
  ALLOWED_MODELS,
  executeOdoo,
  GENERIC_READ_SCOPES,
  isHrModel,
  scopeForModel,
  type OdooScope,
} from './odooCore.js';
import type { EntityRefBus, ToolPIIField } from './kernel-types.js';
import { boundedResultJson, odooPiiFieldsUnder } from './odooToolkit.js';
import type { OdooResponseCache } from './odooResponseCache.js';

const MAX_OUTPUT_CHARS = 40_000;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

export interface OdooReadToolDeps {
  client: OdooClient;
  entityRefBus: EntityRefBus;
  responseCache?: OdooResponseCache;
  accountingFilter?: AccountingFilter;
}

// ---------------------------------------------------------------------------
// shared helpers
// ---------------------------------------------------------------------------

function allowedModelsLine(): string {
  return GENERIC_READ_SCOPES
    .map((s) => `${s}: ${[...ALLOWED_MODELS[s]].sort().join(', ')}`)
    .join(' | ');
}

/** The scope a generic read of `model` runs in, or the refusal to return. */
function genericScopeFor(model: string): { scope: OdooScope } | { refusal: string } {
  if (isHrModel(model)) {
    return { refusal: `Error: hr_model_not_available — "${model}" holds HR data, which these tools do not read. Use the Odoo HR tools.` };
  }
  const scope = scopeForModel(model, GENERIC_READ_SCOPES);
  if (!scope) {
    return { refusal: `Error: model_not_allowed — "${model}" is not in any read whitelist. Allowed — ${allowedModelsLine()}.` };
  }
  return { scope };
}

/** Run an already-scoped read through the core guard and stringify the result. */
async function runRead(
  scope: OdooScope,
  model: string,
  method: string,
  positionalArgs: unknown[],
  kwargs: Record<string, unknown>,
  deps: OdooReadToolDeps,
): Promise<{ ok: true; result: unknown } | { ok: false; message: string }> {
  try {
    const outcome = await executeOdoo(
      { scope, model, method, positionalArgs, kwargs },
      deps,
    );
    if (!outcome.ok) {
      switch (outcome.error.kind) {
        case 'method_not_allowed':
          return {
            ok: false,
            message: `Error: method_not_allowed — ${outcome.error.method}. Allowed: ${[...ALLOWED_METHODS].join(', ')}.`,
          };
        case 'model_not_allowed':
          return {
            ok: false,
            message: `Error: model_not_allowed — ${outcome.error.model} is not in the ${scope} whitelist.`,
          };
        case 'hr_red_line_field':
          return {
            ok: false,
            message: `Error: hr_red_line_field — field \`${outcome.error.field}\` is server-side blocked (wages, tax IDs, bank/private contact data). Not retrievable.`,
          };
        case 'field_not_allowed':
          return {
            ok: false,
            message: `Error: field_not_allowed — ${outcome.error.model}: \`${outcome.error.field}\` is not readable here.`,
          };
        case 'domain_not_allowed':
          return { ok: false, message: `Error: domain_not_allowed — ${outcome.error.model}: ${outcome.error.reason}.` };
        case 'filter_unavailable':
          return { ok: false, message: FILTER_UNAVAILABLE_TEXT(outcome.error.model) };
        default: {
          // A refusal is never an empty result: a new kind fails here first.
          const unknown: never = outcome.error;
          return { ok: false, message: `Error: request_not_allowed — ${String((unknown as { kind?: unknown }).kind)}.` };
        }
      }
    }
    return { ok: true, result: (outcome as { result: unknown }).result };
  } catch (err) {
    if (err instanceof OdooClientError) {
      return { ok: false, message: `Error: odoo_upstream_${String(err.status)} — ${err.message}` };
    }
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, message: `Error: odoo_network_error — ${msg}` };
  }
}

/**
 * An envelope `{ ...head, [itemsKey]: items }` as JSON of at most `maxChars`
 * (unless the head alone is larger), always valid JSON of the same shape
 * (issue #22). Too many items: the
 * trailing ones are dropped whole, never cut mid-record, `count` becomes the
 * number kept, `total` the number read and `truncated` is true. Every key
 * beside the items is a protocol key the privacy shield reads as metadata
 * (`model`, `scope`, `count`, `total`, `truncated`), so the shield still
 * recognises the envelope, takes the items as its rows and applies the
 * declared `records[].…` paths to them. A note in another key would be copied
 * onto every row as a column.
 *
 * @internal exported for the tests
 */
export function boundedEnvelopeJson(
  head: Readonly<Record<string, unknown>>,
  itemsKey: string,
  items: readonly unknown[],
  maxChars: number,
): string {
  const full = JSON.stringify({ ...head, [itemsKey]: items });
  if (full.length <= maxChars) return full;
  const shortened = (kept: readonly unknown[]): Record<string, unknown> => ({
    ...head,
    count: kept.length,
    total: items.length,
    truncated: true,
    [itemsKey]: kept,
  });
  const kept: unknown[] = [];
  // Measured with `count` at its largest, so the digits of the final count
  // never push the answer past `maxChars`.
  let size = JSON.stringify({ ...shortened([]), count: items.length }).length;
  for (const item of items) {
    const itemSize = (JSON.stringify(item) ?? 'null').length + (kept.length > 0 ? 1 : 0);
    if (size + itemSize > maxChars) break;
    kept.push(item);
    size += itemSize;
  }
  return JSON.stringify(shortened(kept));
}

// ---------------------------------------------------------------------------
// odoo_query
// ---------------------------------------------------------------------------

const QueryInputSchema = z.object({
  model: z.string().min(1).max(120),
  domain: z.array(z.unknown()).optional(),
  fields: z.array(z.string()).optional(),
  limit: z.number().int().positive().optional(),
  offset: z.number().int().nonnegative().optional(),
  order: z.string().optional(),
});

/** The key of `odoo_query`'s answer that holds the records. */
const ODOO_QUERY_ITEMS_KEY = 'records';

/**
 * The person fields of `odoo_query`'s records (issue #22): the declarations of
 * `odoo_execute` in the scopes this tool reads, under `records[]`. Registered
 * with the tool (`ToolRegistrationOptions.piiFields`), so the privacy shield
 * masks them whatever an operator's `non_personal_fields` entry says.
 */
export const ODOO_QUERY_PII_FIELDS: readonly ToolPIIField[] = odooPiiFieldsUnder(
  ODOO_QUERY_ITEMS_KEY,
  GENERIC_READ_SCOPES,
);

export const odooQueryToolSpec = {
  name: 'odoo_query',
  description: [
    'Read records from Odoo (read-only search_read). Use for questions about ERP data across the whitelisted accounting models. HR data is not readable here.',
    'Pass the Odoo model (e.g. "account.move", "res.partner"), an optional Odoo domain filter, the fields to return, and a limit.',
    'NEVER creates, updates or deletes.',
    'Answer: `{ model, scope, count, truncated, records }`. A result too large to return keeps its leading records whole; then `total` is the number read in this call (not the number of matches in Odoo) and `count` the number returned — narrow it with `limit`, `fields` or a tighter domain.',
    `Allowed models — ${allowedModelsLine()}.`,
  ].join(' '),
  input_schema: {
    type: 'object' as const,
    properties: {
      model: {
        type: 'string',
        description: 'Odoo model technical name, e.g. "account.move", "res.partner", "account.payment".',
      },
      domain: {
        type: 'array',
        description:
          'Odoo search domain as a nested array, e.g. [["state","=","posted"],["move_type","=","out_invoice"]]. Omit for no filter.',
      },
      fields: {
        type: 'array',
        items: { type: 'string' },
        description: 'Fields to return, e.g. ["name","amount_total","invoice_date"]. Omit to let Odoo choose defaults (heavier).',
      },
      limit: {
        type: 'number',
        description: `Max rows (1–${MAX_LIMIT}, default ${DEFAULT_LIMIT}).`,
      },
      offset: { type: 'number', description: 'Row offset for paging. Default 0.' },
      order: { type: 'string', description: 'Sort, e.g. "invoice_date desc, name asc".' },
    },
    required: ['model'],
  },
};

export const ODOO_QUERY_PROMPT_DOC =
  '\n- `odoo_query`: read-only Odoo ERP reads (search_read) across whitelisted accounting models — pass `model`, optional Odoo `domain` filter, `fields`, `limit` (max 100). NEVER writes. No HR data: HR questions go to the Odoo HR tools. Use `odoo_describe` first if unsure which fields a model exposes.\n';

export function createOdooQueryHandler(deps: OdooReadToolDeps) {
  return async (input: unknown): Promise<string> => {
    const parsed = QueryInputSchema.safeParse(input);
    if (!parsed.success) {
      return `Error: invalid odoo_query input — ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`;
    }
    const { model, domain, fields, limit, offset, order } = parsed.data;
    const routed = genericScopeFor(model);
    if ('refusal' in routed) return routed.refusal;
    const { scope } = routed;
    const kwargs: Record<string, unknown> = {
      limit: Math.min(limit ?? DEFAULT_LIMIT, MAX_LIMIT),
    };
    if (fields) kwargs['fields'] = fields;
    if (offset !== undefined) kwargs['offset'] = offset;
    if (order !== undefined) kwargs['order'] = order;

    const res = await runRead(scope, model, 'search_read', [domain ?? []], kwargs, deps);
    if (!res.ok) return res.message;
    if (!Array.isArray(res.result)) {
      return 'Error: odoo_unexpected_result — search_read did not answer with a list of records.';
    }
    const rows: readonly unknown[] = res.result;
    return boundedEnvelopeJson(
      {
        model,
        scope,
        count: rows.length,
        truncated: rows.length >= Math.min(limit ?? DEFAULT_LIMIT, MAX_LIMIT),
      },
      ODOO_QUERY_ITEMS_KEY,
      rows,
      MAX_OUTPUT_CHARS,
    );
  };
}

// ---------------------------------------------------------------------------
// odoo_describe
// ---------------------------------------------------------------------------

const DescribeInputSchema = z.object({
  model: z.string().min(1).max(120).optional(),
});

export const odooDescribeToolSpec = {
  name: 'odoo_describe',
  description: [
    'Discover the Odoo schema. With no arguments, lists the whitelisted accounting models. HR models are not described here.',
    'With "model" set, lists that model\'s fields (name + type + label, plus the target model as "relation" for many2one/one2many/many2many) via fields_get so you can build a precise odoo_query.',
    'Read-only. Call this before odoo_query when unsure which fields a model exposes.',
  ].join(' '),
  input_schema: {
    type: 'object' as const,
    properties: {
      model: {
        type: 'string',
        description: 'Odoo model technical name to describe its fields, e.g. "account.move". Omit to list the allowed models.',
      },
    },
    required: [],
  },
};

export const ODOO_DESCRIBE_PROMPT_DOC =
  '\n- `odoo_describe`: discover the Odoo schema. No args → list the whitelisted accounting models. `model` set → list that model\'s fields (name + type + label, `relation` = target model of a relational field) via fields_get. Call this before `odoo_query` whenever you are unsure of the exact field names.\n';

export function createOdooDescribeHandler(deps: OdooReadToolDeps) {
  return async (input: unknown): Promise<string> => {
    const parsed = DescribeInputSchema.safeParse(input);
    if (!parsed.success) {
      return `Error: invalid odoo_describe input — ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`;
    }
    const model = parsed.data.model?.trim();

    // No model → list the whitelist, no network call.
    if (!model) {
      return boundedResultJson({
        scopes: GENERIC_READ_SCOPES.map((scope) => ({
          scope,
          models: [...ALLOWED_MODELS[scope]].sort(),
        })),
        methods: [...ALLOWED_METHODS],
      }, MAX_OUTPUT_CHARS);
    }

    const routed = genericScopeFor(model);
    if ('refusal' in routed) return routed.refusal;
    const { scope } = routed;
    const res = await runRead(
      scope,
      model,
      'fields_get',
      [],
      { attributes: ['string', 'type', 'relation', 'help'] },
      deps,
    );
    if (!res.ok) return res.message;
    // fields_get returns a { field: {string,type,relation,help} } map —
    // flatten to a compact list so the model gets the names without the
    // verbose metadata. `relation` names the target model of a relational
    // field (many2one / one2many / many2many), e.g. to follow a join.
    const fieldsMap = (res.result ?? {}) as Record<
      string,
      { string?: string; type?: string; relation?: string }
    >;
    const fields = Object.entries(fieldsMap).map(([name, meta]) => ({
      name,
      type: meta?.type,
      label: meta?.string,
      ...(typeof meta?.relation === 'string' && meta.relation.length > 0
        ? { relation: meta.relation }
        : {}),
    }));
    return boundedEnvelopeJson({ model, scope, count: fields.length }, 'fields', fields, MAX_OUTPUT_CHARS);
  };
}

// ---------------------------------------------------------------------------
// odoo_version
// ---------------------------------------------------------------------------

export const odooVersionToolSpec = {
  name: 'odoo_version',
  description:
    'Report the connected Odoo server version (server_version + version info). Read-only metadata, no business data. Use when the user asks which Odoo version / release the instance runs.',
  input_schema: {
    type: 'object' as const,
    properties: {},
    required: [],
  },
};

export const ODOO_VERSION_PROMPT_DOC =
  '\n- `odoo_version`: report the connected Odoo server version (e.g. "17.0"). Use when the user asks which Odoo version / release the instance is on.\n';

export function createOdooVersionHandler(deps: OdooReadToolDeps) {
  return async (): Promise<string> => {
    try {
      const v: OdooServerVersion = await deps.client.version();
      return JSON.stringify({
        server_version: v.server_version,
        server_serie: v.server_serie,
        server_version_info: v.server_version_info,
        protocol_version: v.protocol_version,
      });
    } catch (err) {
      if (err instanceof OdooClientError) {
        return `Error: odoo_upstream_${String(err.status)} — ${err.message}`;
      }
      const msg = err instanceof Error ? err.message : String(err);
      return `Error: odoo_network_error — ${msg}`;
    }
  };
}
