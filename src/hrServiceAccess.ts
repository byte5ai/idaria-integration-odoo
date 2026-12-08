/**
 * HR data leaves this plugin through one consumer only: `@idaria/agent-odoo-hr`,
 * which registers its HR tools and pages behind its access scopes (ADR 0424).
 * Every other consuming plugin gets
 *
 *  - `odoo.client` without HR records: `execute` refuses every method but
 *    `fields_get` on an HR model (`isHrModel`) before a request leaves for
 *    Odoo. `fields_get` returns the schema, no record, and the kernel's
 *    privacy field classification reads relations through it;
 *  - no `odoo.agentToolkit.hr` and no `odoo.executeTool.hr` (the service
 *    resolves to nothing, as if it were not published).
 *
 * The consumer is the one the kernel names (`perCallerService`, plugin-api
 * >= 1.109), never an id a plugin states about itself.
 */

import { perCallerService, type PerCallerFactory, type ServiceCaller } from '@idaria/plugin-api';

import type { OdooClient, OdooExecuteRequest } from './odooClient.js';
import { isHrModel } from './odooCore.js';

/** The plugin that serves HR data behind its access scopes. */
export const HR_PLUGIN_ID = '@idaria/agent-odoo-hr';

/** The one method on an HR model every consumer may call: schema, no records. */
const SCHEMA_METHOD = 'fields_get';

/** `code` of the refusal a consumer other than the HR plugin gets for an HR model. */
export const HR_MODEL_NOT_AVAILABLE = 'hr_model_not_available';

export class HrModelNotAvailableError extends Error {
  readonly code = HR_MODEL_NOT_AVAILABLE;

  constructor(readonly model: string) {
    super(`${HR_MODEL_NOT_AVAILABLE}: ${model} holds HR data, which is available only to ${HR_PLUGIN_ID}`);
    this.name = 'HrModelNotAvailableError';
  }
}

function isHrPlugin(caller: ServiceCaller): boolean {
  return caller.pluginId === HR_PLUGIN_ID;
}

/**
 * `client` with HR records refused (`fields_get` passes). Every other member
 * is the client's own, bound to it, so session handling and auth reporting
 * stay shared.
 */
export function withoutHrModels(client: OdooClient): OdooClient {
  const execute = async (req: OdooExecuteRequest): Promise<unknown> => {
    if (isHrModel(req.model) && req.method !== SCHEMA_METHOD) throw new HrModelNotAvailableError(req.model);
    return client.execute(req);
  };
  return new Proxy(client, {
    get(target, prop) {
      if (prop === 'execute') return execute;
      const value: unknown = Reflect.get(target, prop, target);
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
}

/** `odoo.client`: the full client for the HR plugin, without HR models for anyone else. */
export function odooClientService(client: OdooClient): PerCallerFactory<OdooClient> {
  const restricted = withoutHrModels(client);
  return perCallerService((caller) => (isHrPlugin(caller) ? client : restricted));
}

/** An HR service (`odoo.agentToolkit.hr`, `odoo.executeTool.hr`): the HR plugin only. */
export function hrPluginOnlyService<T>(impl: T): PerCallerFactory<T | undefined> {
  return perCallerService((caller) => (isHrPlugin(caller) ? impl : undefined));
}
