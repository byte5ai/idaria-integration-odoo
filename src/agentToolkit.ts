/**
 * Odoo agent-toolkit factory.
 *
 * Phase 6: de-duplicates the near-identical `activate()` bodies that the
 * `@idaria/agent-odoo-hr` and `@idaria/agent-odoo-accounting` plugins used to
 * carry. Both packages independently fetched the scoped `odoo.executeTool.*`
 * service, fetched `knowledgeGraph`, built a `createGraphLookupTool(scope)`
 * wrapper, and returned `{ tools: [graphLookup, executeTool] }` — ~95%
 * identical code.
 *
 * Plugins are distributed as isolated ZIP uploads, so the agents cannot
 * statically `import` this code from the integration. Instead the integration
 * assembles the toolkit once per scope and publishes it as a service
 * (`odoo.agentToolkit.{scope}`); the agents become thin consumers:
 *
 *   const toolkit = ctx.services.get<OdooAgentToolkit>('odoo.agentToolkit.hr');
 *
 * The graphLookup tool used to come from the kernel package `@idaria/fact-check` (then `@idaria/verifier`);
 * it is now a local copy (`graphLookupTool.ts`, ADR 0405), so neither this
 * integration nor the agent packages depend on a kernel package.
 */

import { createGraphLookupTool } from './graphLookupTool.js';
import type { KnowledgeGraphLookup, LocalHelperTool } from './kernel-types.js';
import type { OdooScope } from './odooCore.js';

/** Value shape published under `odoo.agentToolkit.{scope}`. */
export interface OdooAgentToolkit {
  readonly tools: LocalHelperTool[];
}

/** Service names the Odoo capability plugins consume to obtain their toolkit. */
export const ODOO_AGENT_TOOLKIT_SERVICE_NAMES: Record<OdooScope, string> = {
  accounting: 'odoo.agentToolkit.accounting',
  hr: 'odoo.agentToolkit.hr',
  // ADR 0421 — published only with the second (CRM) connection configured;
  // built by `buildOdooCrmToolkit` (crm/crmToolkit.ts), not by
  // `buildOdooAgentToolkit`.
  crm: 'odoo.agentToolkit.crm',
};

/**
 * Build the in-process toolkit a scoped Odoo helper runs with:
 *   - `query_graph` — the knowledge-graph lookup tool, scope-locked
 *   - `odoo_execute` — the scope-locked read-only Odoo tool (passed in)
 *
 * `graph` is the kernel's KnowledgeGraph instance; the tool only calls its
 * `findEntities`.
 */
export function buildOdooAgentToolkit(
  scope: Exclude<OdooScope, 'crm'>,
  deps: { executeTool: LocalHelperTool; graph: KnowledgeGraphLookup },
): OdooAgentToolkit {
  const graphLookup = createGraphLookupTool(scope, { graph: deps.graph });
  return {
    tools: [graphLookup, deps.executeTool],
  };
}
