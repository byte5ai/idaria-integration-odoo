/**
 * `query_graph` — the scope-locked knowledge-graph lookup the Odoo helpers
 * run with.
 *
 * Copied from the idaria kernel, `middleware/packages/harness-verifier/src/
 * graphLookupTool.ts` (byte5ai/idaria `main` at 7a16f286), so this plugin
 * builds from the SDK packages on npm alone and no longer imports the kernel
 * package `@idaria/fact-check` (then `@idaria/verifier`, ADR 0405). The behaviour is unchanged: same tool
 * name, description, input schema, model whitelists, defaults and answers. The
 * kernel export goes away later (byte5ai/idaria#2545); until then the two
 * copies must not drift.
 *
 * Differences to the kernel file: the graph and the tool are typed with the
 * narrow local shapes from `kernel-types.ts`, and (integration-odoo 0.9.0,
 * privacy P1/F3) the tool declares `piiFields`. For that, the records of a
 * person model (`res.partner`, `hr.employee`) come back under `people`
 * instead of `entities`, so their names can be declared as PERSON without
 * masking journal, account or department names, and a node's extra fields are
 * columns of the row (`email`, `workPhone` …) instead of a nested `extras`
 * object: the Privacy Shield applies a declaration to the columns of the one
 * record array only. Since 0.9.2 (issue #23) only the props listed per model
 * in `GRAPH_LOOKUP_COLUMNS` are columns of their own; every other prop sits in
 * the declared object column `otherFields`, so a prop nobody declared cannot
 * be cleared by an administrator entry. At runtime `zod` resolves to the host's
 * copy (peer dependency).
 */

import { z } from 'zod';

import type { KnowledgeGraphLookup, LocalHelperTool, ToolPIIField } from './kernel-types.js';
import type { OdooScope } from './odooCore.js';

/**
 * Helper tool that reads stable master-data straight from the graph,
 * without round-tripping to Odoo. Scope-locked at construction time so an
 * HR helper can never query res.partner through it, even if the model
 * tries.
 *
 * Why this is NOT the same as `query_knowledge_graph` (the agent-level
 * tool): the agent-level variant has no scope — it can see the whole
 * graph including other users' sessions. The helper version is locked
 * to its domain-relevant models only, to preserve the existing HR red-line
 * / accounting-scope boundaries.
 *
 * Freshness rule (baked into the tool description): slow-changing master
 * data only. Anything transactional (account.move, account.move.line, hr.leave,
 * hr.contract-data) must still come from Odoo via `odoo_execute`.
 */

const GRAPH_LOOKUP_MODELS: Record<OdooScope, ReadonlySet<string>> = {
  accounting: new Set([
    'res.partner',
    'account.journal',
    'account.account',
    'res.currency',
    'hr.department',
  ]),
  hr: new Set(['hr.employee', 'hr.department']),
  // integration-odoo 0.9.0: no graph lookup for the CRM scope. The graph
  // mirrors the MAIN connection's database (entity sync); the CRM reads a
  // second connection that may be another database (ADR 0421 §6), so a
  // partner id from the graph need not be the CRM's. The CRM toolkit has no
  // `query_graph`; the set stays empty so a stray call answers "not allowed".
  crm: new Set<string>(),
};

/** Models whose graph nodes are persons or partners (`people` in the answer). */
const PERSON_MODELS: ReadonlySet<string> = new Set(['res.partner', 'hr.employee']);

/**
 * The synced props a row carries as columns of their own, per model: the
 * fields `OdooEntitySync` writes, each either declared below or reviewed as
 * not personal (issue #23). Any other prop on a node (one a later sync adds,
 * one another writer puts on an `odoo` node) goes into the one column
 * {@link UNDECLARED_COLUMN}, which is declared: fail closed, it stays masked
 * whatever an administrator's `non_personal_fields` entry says. A new prop becomes
 * a column of its own only by being listed here, and declared if it can hold
 * a person.
 *
 * Reviewed as not personal on their own (issue #23): partner flags and ranks,
 * an employee's job title and department, journal, account and currency
 * fields. A job title or department next to a masked name can narrow down a
 * person; they stay undeclared so that an administrator can release them
 * (ADR 0091), and are masked by the shield's shape rules until then.
 */
const GRAPH_LOOKUP_COLUMNS: Readonly<Record<string, ReadonlySet<string>>> = {
  'res.partner': new Set(['email', 'vat', 'isCompany', 'customerRank', 'supplierRank']),
  'hr.employee': new Set(['workEmail', 'workPhone', 'jobTitle', 'departmentName']),
  'hr.department': new Set(['managerName']),
  'account.journal': new Set(['code', 'type', 'currency']),
  'account.account': new Set(['code', 'accountType', 'currency', 'deprecated']),
  'res.currency': new Set(['symbol', 'rounding', 'decimalPlaces', 'active']),
};

/** The column that holds a node's props outside {@link GRAPH_LOOKUP_COLUMNS}. */
const UNDECLARED_COLUMN = 'otherFields';

/**
 * Privacy-shield declarations of the answer, one column each. `people[]`
 * holds res.partner / hr.employee nodes (entity-sync fields `email`, `vat` /
 * `workEmail`, `workPhone`); `entities[]` holds the rest, where only a
 * department's `managerName` is a person. The value is its own dedup key for
 * scalars; a VAT id is masked with the ORG label (a sole trader's VAT id
 * identifies a person). `otherFields` (issue #23) holds every prop not
 * listed in {@link GRAPH_LOOKUP_COLUMNS} and is masked as one column.
 */
const GRAPH_LOOKUP_PII_FIELDS: readonly ToolPIIField[] = [
  { path: 'people[].displayName', idPath: 'people[].id', type: 'PERSON' },
  { path: 'people[].email', idPath: 'people[].email', type: 'EMAIL' },
  { path: 'people[].workEmail', idPath: 'people[].workEmail', type: 'EMAIL' },
  { path: 'people[].workPhone', idPath: 'people[].workPhone', type: 'PHONE' },
  { path: 'people[].vat', idPath: 'people[].vat', type: 'ORG' },
  { path: 'entities[].managerName', idPath: 'entities[].managerName', type: 'PERSON' },
  // Issue #23: whatever is not listed in GRAPH_LOOKUP_COLUMNS, masked as one
  // object column (keyed by the row's id) that no administrator entry clears.
  { path: `people[].${UNDECLARED_COLUMN}`, idPath: 'people[].id', type: 'PERSON' },
  { path: `entities[].${UNDECLARED_COLUMN}`, idPath: 'entities[].id', type: 'PERSON' },
];

const GraphLookupInputSchema = z.object({
  model: z.string().min(1).max(120),
  name_contains: z.string().min(1).max(200).optional(),
  limit: z.number().int().min(1).max(200).default(25),
});

export function createGraphLookupTool(
  scope: OdooScope,
  deps: { graph: KnowledgeGraphLookup },
): LocalHelperTool {
  const allowed = [...GRAPH_LOOKUP_MODELS[scope]].sort();
  return {
    piiFields: GRAPH_LOOKUP_PII_FIELDS,
    spec: {
      name: 'query_graph',
      description: [
        'Read-only lookup of pre-synced business master-data from the local knowledge graph.',
        `Allowed models in the ${scope} scope: ${allowed.join(', ')}.`,
        'Use this BEFORE `odoo_execute` whenever the question is about stable master data — names of journals, departments, partners, accounts — because the graph answers in <10 ms instead of an Odoo round-trip.',
        'Data is synced from Odoo every 6h. Transactional state (open invoices, payments, leaves, contract amounts) is NOT in the graph and MUST come from `odoo_execute`.',
        'Input: `model` (required) + optional `name_contains` for case-insensitive substring on displayName/id + optional `limit` (default 25, max 200).',
        'Answer: `{ model, count, people }` for res.partner / hr.employee, `{ model, count, entities }` for every other model; each row has `id`, `displayName` and the node\'s synced fields as further columns (e.g. `email`, `jobTitle`, `managerName`); fields the plugin does not know are kept together in `otherFields`.',
        scope === 'hr'
          ? 'HR entities in the graph are already red-line-scrubbed (no wage, no private contact, no bank).'
          : '',
      ]
        .filter((s) => s.length > 0)
        .join(' '),
      input_schema: {
        type: 'object',
        properties: {
          model: {
            type: 'string',
            description: `Exact Odoo model name. One of: ${allowed.join(', ')}.`,
          },
          name_contains: {
            type: 'string',
            description: 'Case-insensitive substring match on displayName or id.',
          },
          limit: { type: 'integer' },
        },
        required: ['model'],
      },
    },
    async handle(input: unknown): Promise<string> {
      const parsed = GraphLookupInputSchema.safeParse(input);
      if (!parsed.success) {
        return `Error: invalid query_graph input — ${parsed.error.issues
          .map((i) => `${i.path.join('.')}: ${i.message}`)
          .join('; ')}`;
      }
      const { model, name_contains, limit } = parsed.data;
      if (!GRAPH_LOOKUP_MODELS[scope].has(model)) {
        return `Error: model_not_allowed — ${model} is not in the ${scope}-scope graph whitelist (${allowed.join(', ')}). Use \`odoo_execute\` for other models.`;
      }
      try {
        const entities = await deps.graph.findEntities({
          model,
          ...(name_contains ? { nameContains: name_contains } : {}),
          limit,
        });
        const rows = entities.map((e) => ({
          ...collectExtras(model, e.props),
          id: e.props['id'],
          displayName: e.props['displayName'],
        }));
        return JSON.stringify({
          model,
          count: entities.length,
          ...(PERSON_MODELS.has(model) ? { people: rows } : { entities: rows }),
        });
      } catch (err) {
        return `Error: graph lookup failed — ${err instanceof Error ? err.message : String(err)}`;
      }
    },
  };
}

/**
 * The extra fields of a node as columns of its row. The `system`, `model`,
 * `id` and `displayName` keys (returned by the caller) and empty values are
 * skipped. A prop listed for the model in {@link GRAPH_LOOKUP_COLUMNS} is a
 * column of its own; every other prop goes into {@link UNDECLARED_COLUMN}
 * (issue #23), present only when there is one.
 */
function collectExtras(
  model: string,
  props: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const listed = GRAPH_LOOKUP_COLUMNS[model] ?? new Set<string>();
  const skip = new Set(['system', 'model', 'id', 'displayName']);
  const columns: Record<string, unknown> = {};
  const undeclared: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(props)) {
    if (skip.has(k)) continue;
    if (v === undefined || v === null || v === '') continue;
    if (listed.has(k)) columns[k] = v;
    else undeclared[k] = v;
  }
  return Object.keys(undeclared).length > 0
    ? { ...columns, [UNDECLARED_COLUMN]: undeclared }
    : columns;
}
