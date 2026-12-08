/**
 * `query_graph` — the scope-locked knowledge-graph lookup the Odoo sub-agents
 * run with.
 *
 * Copied from the idaria core, `middleware/packages/harness-verifier/src/
 * graphLookupTool.ts` (byte5ai/idaria `main` at 7a16f286), so this plugin
 * builds from the SDK packages on npm alone and no longer imports the kernel
 * package `@idaria/verifier` (ADR 0405). The behaviour is unchanged: same tool
 * name, description, input schema, model whitelists, defaults and answers. The
 * kernel export goes away later (byte5ai/idaria#2545); until then the two
 * copies must not drift.
 *
 * Differences to the core file are types only: the graph and the tool are
 * typed with the narrow local shapes from `kernel-types.ts` instead of the
 * plugin-api types, like every other kernel surface in this plugin. At runtime
 * `zod` resolves to the host's copy (peer dependency), the same zod the
 * verifier package used.
 */

import { z } from 'zod';

import type { KnowledgeGraphLookup, LocalSubAgentTool } from './kernel-types.js';
import type { OdooScope } from './odooCore.js';

/**
 * Sub-agent tool that reads stable master-data straight from the graph,
 * without round-tripping to Odoo. Scope-locked at construction time so an
 * HR sub-agent can never query res.partner through it, even if the LLM
 * tries.
 *
 * Why this is NOT the same as `query_knowledge_graph` (the orchestrator
 * tool): the orchestrator's variant has no scope — it can see the whole
 * graph including other users' sessions. The sub-agent version is locked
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

const GraphLookupInputSchema = z.object({
  model: z.string().min(1).max(120),
  name_contains: z.string().min(1).max(200).optional(),
  limit: z.number().int().min(1).max(200).default(25),
});

export function createGraphLookupTool(
  scope: OdooScope,
  deps: { graph: KnowledgeGraphLookup },
): LocalSubAgentTool {
  const allowed = [...GRAPH_LOOKUP_MODELS[scope]].sort();
  return {
    spec: {
      name: 'query_graph',
      description: [
        'Read-only lookup of pre-synced business master-data from the local knowledge graph.',
        `Allowed models in the ${scope} scope: ${allowed.join(', ')}.`,
        'Use this BEFORE `odoo_execute` whenever the question is about stable master data — names of journals, departments, partners, accounts — because the graph answers in <10 ms instead of an Odoo round-trip.',
        'Data is synced from Odoo every 6h. Transactional state (open invoices, payments, leaves, contract amounts) is NOT in the graph and MUST come from `odoo_execute`.',
        'Input: `model` (required) + optional `name_contains` for case-insensitive substring on displayName/id + optional `limit` (default 25, max 200).',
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
        return JSON.stringify({
          model,
          count: entities.length,
          entities: entities.map((e) => ({
            id: e.props['id'],
            displayName: e.props['displayName'],
            extras: collectExtras(e.props),
          })),
        });
      } catch (err) {
        return `Error: graph lookup failed — ${err instanceof Error ? err.message : String(err)}`;
      }
    },
  };
}

/**
 * Pull the useful extra fields off a node. We skip the `system`, `model`,
 * `id`, `displayName` keys (already returned at the top level) and every
 * internal-bookkeeping key so the sub-agent doesn't waste tokens.
 */
function collectExtras(props: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const skip = new Set(['system', 'model', 'id', 'displayName']);
  for (const [k, v] of Object.entries(props)) {
    if (skip.has(k)) continue;
    if (v === undefined || v === null || v === '') continue;
    out[k] = v;
  }
  return out;
}
