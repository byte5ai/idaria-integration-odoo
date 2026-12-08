/**
 * HR data leaves this plugin through one consumer only: `@idaria/agent-odoo-hr`,
 * which registers its HR tools and pages behind its access scopes (ADR 0424).
 * Every other consuming plugin, the kernel included, gets
 *
 *  - `odoo.client` as a read-only facade over the accounting scope: the same
 *    allow-list as the generic tools (`executeOdoo`, accounting models, read
 *    methods, paths into other models only to who it is, payroll and private
 *    contacts left out by the accounting filter), plus `fields_get`
 *    on any model (schema only, red lines stripped). Nothing else reaches
 *    Odoo. The facade holds no reference a consumer could reach the client
 *    through;
 *  - its own `odoo.cache`, so it neither reads nor fills the integration's;
 *  - no `odoo.agentToolkit.hr` and no `odoo.executeTool.hr` (the service
 *    resolves to nothing, as if it were not published).
 *
 * The consumer is the one the kernel names (`perCallerService`, plugin-api
 * >= 1.109), never an id a plugin states about itself.
 */

import { perCallerService, type PerCallerFactory, type ServiceCaller } from '@idaria/plugin-api';

import type { EntityRefBus } from './kernel-types.js';
import type { OdooClient, OdooExecuteRequest, OdooServerVersion } from './odooClient.js';
import { executeOdoo, isHrModel, stripRedLineFields, type OdooCoreError, type OdooScope } from './odooCore.js';
import { OdooResponseCache } from './odooResponseCache.js';
import type { AccountingFilter } from './accountingExclusions.js';

/** The plugin that serves HR data behind its access scopes. */
export const HR_PLUGIN_ID = '@idaria/agent-odoo-hr';

/** `code` of the refusal a consumer other than the HR plugin gets for an HR model. */
export const HR_MODEL_NOT_AVAILABLE = 'hr_model_not_available';

/** `code` of a request the facade refuses for another reason. */
export const ODOO_REQUEST_NOT_ALLOWED = 'odoo_request_not_allowed';

/** The one method on an HR model the facade passes: schema, no records. */
const SCHEMA_METHOD = 'fields_get';

/** The scope every other read of the facade runs in. */
const FACADE_SCOPE: OdooScope = 'accounting';

export class HrModelNotAvailableError extends Error {
  readonly code = HR_MODEL_NOT_AVAILABLE;

  constructor(readonly model: string) {
    super(`${HR_MODEL_NOT_AVAILABLE}: ${model} holds HR data, which is available only to ${HR_PLUGIN_ID}`);
    this.name = 'HrModelNotAvailableError';
  }
}

export class OdooRequestNotAllowedError extends Error {
  readonly code = ODOO_REQUEST_NOT_ALLOWED;

  constructor(readonly refusal: OdooCoreError | { kind: 'invalid_request' }) {
    super(`${ODOO_REQUEST_NOT_ALLOWED}: ${refusal.kind}`);
    this.name = 'OdooRequestNotAllowedError';
  }
}

/** The members a consumer other than the HR plugin gets: nothing else. */
export interface RestrictedOdooClient {
  execute(req: OdooExecuteRequest): Promise<unknown>;
  version(): Promise<OdooServerVersion>;
  getDb(): Promise<string>;
  getUid(): Promise<number>;
  checkCredentials(): Promise<void>;
}

export interface RestrictedClientDeps {
  readonly entityRefBus: EntityRefBus;
  readonly responseCache?: OdooResponseCache;
  /** Payroll and private contacts out of the accounting scope. */
  readonly accountingFilter: AccountingFilter;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * A copy of `req` built from checked values: strings for model and method, a
 * structured clone of the arguments (each getter read once, no functions, no
 * `toJSON`). What is checked is what is sent.
 */
function checkedRequest(req: unknown): OdooExecuteRequest {
  if (!isPlainObject(req)) throw new OdooRequestNotAllowedError({ kind: 'invalid_request' });
  const { model, method, positionalArgs, kwargs } = req;
  if (typeof model !== 'string' || typeof method !== 'string') {
    throw new OdooRequestNotAllowedError({ kind: 'invalid_request' });
  }
  if (!Array.isArray(positionalArgs) || !isPlainObject(kwargs)) {
    throw new OdooRequestNotAllowedError({ kind: 'invalid_request' });
  }
  let copy: { positionalArgs: unknown[]; kwargs: Record<string, unknown> };
  try {
    copy = structuredClone({ positionalArgs, kwargs });
  } catch {
    throw new OdooRequestNotAllowedError({ kind: 'invalid_request' });
  }
  return { model, method, positionalArgs: copy.positionalArgs, kwargs: copy.kwargs };
}

/**
 * The facade for every consumer but the HR plugin. Frozen closures over
 * `client`; the object carries no reference to it.
 */
export function restrictedOdooClient(client: OdooClient, deps: RestrictedClientDeps): RestrictedOdooClient {
  const execute = async (raw: OdooExecuteRequest): Promise<unknown> => {
    const req = checkedRequest(raw);
    // The schema of any model: field metadata, no records, red lines dropped
    // (the kernel's privacy field classification follows relations with it).
    if (req.method === SCHEMA_METHOD) {
      const attributes = req.kwargs['attributes'];
      const schema = await client.execute({
        model: req.model,
        method: SCHEMA_METHOD,
        positionalArgs: [],
        kwargs: Array.isArray(attributes) && attributes.every((a) => typeof a === 'string') ? { attributes } : {},
      });
      return stripRedLineFields(req.model, schema);
    }
    if (isHrModel(req.model)) throw new HrModelNotAvailableError(req.model);
    const scope: OdooScope = FACADE_SCOPE;
    const outcome = await executeOdoo(
      { scope, ...req },
      {
        client,
        entityRefBus: deps.entityRefBus,
        accountingFilter: deps.accountingFilter,
        ...(deps.responseCache ? { responseCache: deps.responseCache } : {}),
      },
    );
    if (!outcome.ok) throw new OdooRequestNotAllowedError(outcome.error);
    return outcome.result;
  };
  return Object.freeze({
    execute,
    version: () => client.version(),
    getDb: () => client.getDb(),
    getUid: () => client.getUid(),
    checkCredentials: () => client.checkCredentials(),
  });
}

function isHrPlugin(caller: ServiceCaller): boolean {
  return caller.pluginId === HR_PLUGIN_ID;
}

/** `odoo.client`: the full client for the HR plugin, the facade for anyone else. */
export function odooClientService(
  client: OdooClient,
  deps: RestrictedClientDeps,
): PerCallerFactory<OdooClient | RestrictedOdooClient> {
  const restricted = restrictedOdooClient(client, deps);
  return perCallerService((caller) => (isHrPlugin(caller) ? client : restricted));
}

/** `odoo.cache`: a cache of its own for every consumer (memoized per caller
 *  by the kernel), never the integration's. */
export function odooCacheService(): PerCallerFactory<OdooResponseCache> {
  return perCallerService(() => new OdooResponseCache());
}

/** An HR service (`odoo.agentToolkit.hr`, `odoo.executeTool.hr`): the HR plugin only. */
export function hrPluginOnlyService<T>(impl: T): PerCallerFactory<T | undefined> {
  return perCallerService((caller) => (isHrPlugin(caller) ? impl : undefined));
}
