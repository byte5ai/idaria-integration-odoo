import type { OdooClient } from './odooClient.js';
import type { EntityRefBus } from './kernel-types.js';
import { extractOdooEntityRefs } from './odooEntityExtractor.js';
import { isCacheable, type OdooResponseCache } from './odooResponseCache.js';

export type OdooScope = 'accounting' | 'hr' | 'crm';

/**
 * Scope order for {@link scopeForModel}. Scopes may overlap (`res.partner` is
 * in `accounting` and `crm`); the first scope in this order that lists a model
 * is its primary scope. `crm` comes last so every model that existed before
 * the CRM scope keeps the scope it had (integration-odoo 0.9.0).
 */
export const SCOPE_ORDER: readonly OdooScope[] = ['accounting', 'hr', 'crm'];

/**
 * Methods the sub-agent (and any legacy proxy caller) is allowed to invoke
 * via execute_kw. Anything outside this set is a write or control-flow
 * operation that must never reach Odoo.
 */
export const ALLOWED_METHODS = new Set<string>([
  'search',
  'search_read',
  'read',
  'search_count',
  'read_group',
  'fields_get',
]);

/**
 * Resolve the primary scope of a model, or `undefined` if it is in no
 * whitelist. Scopes may overlap (`res.partner` is in `accounting` and `crm`),
 * so the first scope in {@link SCOPE_ORDER} that lists the model wins: a model
 * that was in `accounting` or `hr` before 0.9.0 keeps that scope. Used by the
 * generic `odoo_query` / `odoo_describe` native tools to auto-route a read
 * through the right scope guard (and thus the right HR red-line stripping)
 * without the model having to pass a scope explicitly.
 */
export function scopeForModel(
  model: string,
  scopes: readonly OdooScope[] = SCOPE_ORDER,
): OdooScope | undefined {
  return scopes.find((scope) => ALLOWED_MODELS[scope].has(model));
}

/**
 * The scopes the MAIN connection reads (ADR 0421 §6): the generic
 * `odoo_query` / `odoo_describe` tools route only into these. The `crm`
 * scope is read over the second connection, through `odoo.agentToolkit.crm`.
 */
export const MAIN_CONNECTION_SCOPES: readonly OdooScope[] = ['accounting', 'hr'];

/** Every scope whose whitelist lists `model`, in {@link SCOPE_ORDER}. */
export function scopesForModel(model: string): readonly OdooScope[] {
  return SCOPE_ORDER.filter((scope) => ALLOWED_MODELS[scope].has(model));
}

export const ALLOWED_MODELS: Record<OdooScope, Set<string>> = {
  accounting: new Set([
    'account.move',
    'account.move.line',
    'account.payment',
    'res.partner',
    'account.account',
    'account.journal',
    'res.currency',
    // Analytic accounting (Kostenstellen). `account.analytic.account` is the
    // dimension table (ID, name, code, plan) — slow-changing, cacheable.
    // `account.analytic.line` are per-invoice analytic entries (who booked
    // what on which cost centre) — hot, NOT cacheable. Read-only like every
    // other model in this scope.
    'account.analytic.account',
    'account.analytic.line',
  ]),
  hr: new Set([
    'hr.employee',
    'hr.employee.public',
    'hr.department',
    'hr.job',
    'hr.contract',
    'hr.leave',
    'hr.leave.allocation',
    'hr.leave.type',
    'hr.attendance',
    'hr.applicant',
    'resource.calendar',
    'resource.calendar.leaves',
    'resource.calendar.attendance',
    'hr.work.location',
  ]),
  // integration-odoo 0.9.0, ADR 0421 — read over the second (CRM) connection
  // only. `res.partner` overlaps with `accounting`. `res.users` is limited to
  // its name ({@link RES_USERS_ALLOWED_FIELDS}): the CRM needs the salesperson
  // label, not logins, e-mail or settings.
  crm: new Set([
    'crm.lead',
    'crm.stage',
    'crm.team',
    'crm.tag',
    'crm.lost.reason',
    'mail.activity.type',
    'res.partner',
    'res.users',
  ]),
};

/**
 * The only `res.users` fields a request may name (in `fields`, the domain or
 * `order`) and the only ones a result keeps. A request for `res.users` must
 * name its `fields` for `read` / `search_read`, since Odoo returns every
 * readable field otherwise.
 */
export const RES_USERS_ALLOWED_FIELDS: ReadonlySet<string> = new Set(['id', 'name', 'display_name']);

/** Methods allowed on `res.users`: no `read_group` (it aggregates any field). */
const RES_USERS_ALLOWED_METHODS: ReadonlySet<string> = new Set([
  'search',
  'search_read',
  'read',
  'search_count',
  'fields_get',
]);

/**
 * HR red-line fields: never surfaced to the agent or user. Blocked in the
 * request and stripped from the response. Keeps compensation, tax IDs,
 * banking details, private addresses, and emergency contacts out of reach.
 */
export const HR_RED_LINE_FIELDS = new Set<string>([
  'wage',
  'hourly_wage',
  'struct_id',
  'ssnid',
  'sinid',
  'identification_id',
  'passport_id',
  'permit_no',
  'bank_account_id',
  'private_street',
  'private_street2',
  'private_zip',
  'private_city',
  'private_country_id',
  'private_email',
  'private_phone',
  'emergency_contact',
  'emergency_phone',
  // integration-odoo 0.9.0 (security review F11): the attendance PIN and the
  // badge barcode are credentials, digits only, so no detector catches them.
  'pin',
  'barcode',
]);

export const HR_CONTRACT_BLOCKED_ALWAYS = new Set<string>([
  'wage',
  'hourly_wage',
  'struct_id',
]);

export type OdooCoreError =
  | { kind: 'method_not_allowed'; method: string }
  | { kind: 'model_not_allowed'; model: string; scope: OdooScope }
  | { kind: 'hr_red_line_field'; field: string }
  | { kind: 'field_not_allowed'; model: string; field: string };

export interface OdooExecuteArgs {
  scope: OdooScope;
  model: string;
  method: string;
  positionalArgs: unknown[];
  kwargs: Record<string, unknown>;
}

/**
 * Validates a request against the scope's whitelists + HR red-line rules and
 * runs it. Publishes EntityRefs on success. Used by both the sub-agent
 * toolkit and (historically) the HTTP proxy route — single source of truth.
 */
export async function executeOdoo(
  args: OdooExecuteArgs,
  deps: {
    client: OdooClient;
    entityRefBus: EntityRefBus;
    responseCache?: OdooResponseCache;
  },
): Promise<{ ok: true; result: unknown } | { ok: false; error: OdooCoreError }> {
  if (!ALLOWED_METHODS.has(args.method)) {
    return { ok: false, error: { kind: 'method_not_allowed', method: args.method } };
  }
  if (!ALLOWED_MODELS[args.scope].has(args.model)) {
    return {
      ok: false,
      error: { kind: 'model_not_allowed', model: args.model, scope: args.scope },
    };
  }
  if (args.scope === 'hr') {
    const violation = findRedLineFieldViolation(args.model, args.kwargs);
    if (violation !== undefined) {
      return { ok: false, error: { kind: 'hr_red_line_field', field: violation } };
    }
  }
  if (args.model === 'res.users') {
    const refusal = checkResUsersRequest(args);
    if (refusal !== undefined) return { ok: false, error: refusal };
  }
  if (args.scope === 'crm') {
    const refusal = checkCrmUserTraversal(args);
    if (refusal !== undefined) return { ok: false, error: refusal };
  }

  // Whitelist cache for slow-changing lookups (chart-of-accounts, journals,
  // departments, fields_get …). We cache **before** red-line stripping so a
  // cached HR read still runs through the strip on each hit — never bypasses
  // safety. Hot transactional models (account.move etc.) are NOT cacheable
  // and fall straight through.
  const cache = deps.responseCache;
  const cacheable = cache !== undefined && isCacheable(args.model, args.method);
  let result: unknown;
  if (cacheable) {
    const cached = cache.get({
      scope: args.scope,
      model: args.model,
      method: args.method,
      kwargs: args.kwargs,
      positionalArgs: args.positionalArgs,
    });
    if (cached !== undefined) {
      result = cached;
    }
  }
  if (result === undefined) {
    result = await deps.client.execute({
      model: args.model,
      method: args.method,
      positionalArgs: args.positionalArgs,
      kwargs: args.kwargs,
    });
    if (cacheable && cache !== undefined) {
      cache.put(
        {
          scope: args.scope,
          model: args.model,
          method: args.method,
          kwargs: args.kwargs,
          positionalArgs: args.positionalArgs,
        },
        result,
      );
    }
  }
  if (args.scope === 'hr') {
    result = stripRedLineFields(args.model, result);
  }
  if (args.model === 'res.users' && args.method !== 'fields_get') {
    result = keepResUsersFields(result);
  }
  for (const ref of extractOdooEntityRefs(args.model, args.method, result)) {
    deps.entityRefBus.publish(ref);
  }
  return { ok: true, result };
}

function findRedLineFieldViolation(
  model: string,
  kwargs: Record<string, unknown>,
): string | undefined {
  const fields = kwargs['fields'];
  if (!Array.isArray(fields)) return undefined;
  for (const field of fields) {
    if (typeof field !== 'string') continue;
    if (HR_RED_LINE_FIELDS.has(field)) return field;
    if (model === 'hr.contract' && HR_CONTRACT_BLOCKED_ALWAYS.has(field)) return field;
    for (const segment of field.split('.')) {
      if (HR_RED_LINE_FIELDS.has(segment)) return field;
    }
  }
  return undefined;
}

function stripRedLineFields(model: string, value: unknown): unknown {
  if (Array.isArray(value)) return value.map((v) => stripRedLineFields(model, v));
  if (typeof value === 'object' && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value)) {
      if (HR_RED_LINE_FIELDS.has(key)) continue;
      if (model === 'hr.contract' && HR_CONTRACT_BLOCKED_ALWAYS.has(key)) continue;
      out[key] = stripRedLineFields(model, v);
    }
    return out;
  }
  return value;
}

/**
 * `res.users` is readable for its name only. A request is refused when it
 * uses another method than {@link RES_USERS_ALLOWED_METHODS}, reads records
 * without naming `fields`, or names a field outside
 * {@link RES_USERS_ALLOWED_FIELDS} in `fields`, the domain or `order`. A
 * dotted path (`partner_id.email`) counts by its first segment.
 */
function checkResUsersRequest(args: OdooExecuteArgs): OdooCoreError | undefined {
  if (!RES_USERS_ALLOWED_METHODS.has(args.method)) {
    return { kind: 'method_not_allowed', method: args.method };
  }
  if (args.method === 'fields_get') return undefined;
  const refuse = (field: string): OdooCoreError => ({ kind: 'field_not_allowed', model: args.model, field });
  if (args.method === 'read' || args.method === 'search_read') {
    // `fields` as keyword or as the second positional argument of both.
    const lists = [args.kwargs['fields'], args.positionalArgs[1]].filter((v) => v !== undefined);
    if (lists.length === 0) return refuse('(all fields)');
    for (const list of lists) {
      if (!Array.isArray(list) || list.length === 0) return refuse('(all fields)');
      for (const field of list) {
        if (typeof field !== 'string' || !RES_USERS_ALLOWED_FIELDS.has(field)) return refuse(String(field));
      }
    }
  }
  const domains = [args.kwargs['domain'], args.method === 'read' ? undefined : args.positionalArgs[0]];
  for (const field of domains.flatMap((domain) => domainFields(domain))) {
    if (!RES_USERS_ALLOWED_FIELDS.has(firstSegment(field))) return refuse(field);
  }
  // `order` as keyword, or positional: search(domain, offset, limit, order),
  // search_read(domain, fields, offset, limit, order).
  const positionalOrder =
    args.method === 'search' ? args.positionalArgs[3] : args.method === 'search_read' ? args.positionalArgs[4] : undefined;
  for (const order of [args.kwargs['order'], positionalOrder]) {
    if (order === undefined || order === null || order === false) continue;
    if (typeof order !== 'string') return refuse('(order)');
    for (const part of order.split(',')) {
      const field = part.trim().split(/\s+/)[0] ?? '';
      if (field !== '' && !RES_USERS_ALLOWED_FIELDS.has(firstSegment(field))) return refuse(field);
    }
  }
  return undefined;
}

/** Fields of CRM-scope models that point to `res.users`. */
const CRM_USER_RELATIONS: ReadonlySet<string> = new Set([
  'user_id',
  'user_ids',
  'create_uid',
  'write_uid',
  'activity_user_id',
]);

/**
 * In the CRM scope a domain may not reach past a user's name through a
 * relation (`user_id.login`, `create_uid.email` …): that would read
 * `res.users` fields the name-only rule keeps closed, as an existence test.
 * `user_id.name` / `user_id.display_name` / `user_id.id` stay allowed.
 */
function checkCrmUserTraversal(args: OdooExecuteArgs): OdooCoreError | undefined {
  const domains = [args.kwargs['domain'], args.method === 'read' ? undefined : args.positionalArgs[0]];
  for (const field of domains.flatMap((domain) => domainFields(domain))) {
    const segments = field.split('.');
    for (let i = 0; i < segments.length - 1; i += 1) {
      if (!CRM_USER_RELATIONS.has(segments[i] ?? '')) continue;
      const rest = segments.slice(i + 1);
      if (rest.length !== 1 || !RES_USERS_ALLOWED_FIELDS.has(rest[0] ?? '')) {
        return { kind: 'field_not_allowed', model: args.model, field };
      }
    }
  }
  return undefined;
}

function firstSegment(field: string): string {
  return field.split('.')[0] ?? field;
}

/** The field names of an Odoo domain's leaves (`[field, op, value]`). */
function domainFields(domain: unknown): string[] {
  if (!Array.isArray(domain)) return [];
  const out: string[] = [];
  for (const term of domain) {
    if (Array.isArray(term) && typeof term[0] === 'string') out.push(term[0]);
  }
  return out;
}

function keepResUsersFields(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((v) => keepResUsersFields(v));
  if (typeof value === 'object' && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value)) {
      if (RES_USERS_ALLOWED_FIELDS.has(key)) out[key] = v;
    }
    return out;
  }
  return value;
}
