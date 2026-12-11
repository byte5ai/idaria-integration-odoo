/**
 * `odoo.agentToolkit.crm@1` (ADR 0421): the tools a capability plugin
 * (`idaria-agent-odoo-crm`) registers for the CRM agent.
 *
 * - `odoo_execute`: read-only, CRM scope, over the second connection.
 * - with writing switched on and a guard that passes at activation, the four
 *   write tools of `crmTools.ts`. They check everything again per call.
 *
 * No `query_graph`: the knowledge graph mirrors the MAIN connection's
 * database, which need not be the CRM's (a partner id from it could point to
 * another record). The value is published only when the CRM connection is
 * configured (ADR 0421 §6).
 */

import type { EntityRef, EntityRefBus, LocalSubAgentTool } from '../kernel-types.js';
import { createOdooExecuteTool } from '../odooToolkit.js';
import type { OdooReadToolDeps } from '../odooReadTools.js';
import { createCrmWriteTools, type CrmToolDeps, type OdooCrmTool } from './crmTools.js';
import { checkWriteTarget } from './crmWriteGuard.js';

/** Value published under `odoo.agentToolkit.crm`. */
export interface OdooCrmAgentToolkit {
  readonly tools: ReadonlyArray<LocalSubAgentTool | OdooCrmTool>;
  /** Whether the write tools are part of `tools`. */
  readonly writesOffered: boolean;
}

/** Drops every ref: for a CRM database that is not the main one. */
export const NO_ENTITY_REFS: EntityRefBus = {
  publish(_ref: EntityRef): void {
    /* another database's ids must not join the main `odoo` system */
  },
};

/** Same Odoo database as the main connection (URL and database name). */
export function isSameOdooDatabase(
  main: { url: string; db: string | undefined },
  crm: { url: string; db: string | undefined },
): boolean {
  const norm = (v: string): string => v.trim().replace(/\/+$/, '').toLowerCase();
  return norm(main.url) === norm(crm.url) && (main.db ?? '') === (crm.db ?? '');
}

export function buildOdooCrmToolkit(
  read: OdooReadToolDeps,
  write: Omit<CrmToolDeps, 'read'>,
): OdooCrmAgentToolkit {
  const execute = createOdooExecuteTool('crm', read);
  const live = write.live();
  const writesOffered =
    live.writesEnabled && checkWriteTarget(live).ok && live.crmUrl !== undefined;
  if (!writesOffered) return { tools: [execute], writesOffered };
  return { tools: [execute, ...createCrmWriteTools({ ...write, read })], writesOffered };
}
