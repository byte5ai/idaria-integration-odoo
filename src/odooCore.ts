import type { OdooClient } from './odooClient.js';
import type { EntityRef, EntityRefBus } from './kernel-types.js';
import { extractOdooEntityRefs } from './odooEntityExtractor.js';
import { isCacheable, type OdooResponseCache } from './odooResponseCache.js';
import { EXCLUDING_MODELS, type AccountingFilter, type PinTerm } from './accountingExclusions.js';
import {
  checkPaths,
  isRecordIdValue,
  isToMany,
  refusedKwargs,
  withoutClosedValues,
  type FieldsOf,
  type PathStep,
  type PathStepInput,
} from './requestPolicy.js';
import {
  MAIL_MESSAGE_ALLOWED_FIELDS,
  MAIL_MESSAGE_MODEL,
  MAIL_MESSAGE_QUERY_FIELDS,
  NOTE_MESSAGE_TYPE,
  pinToNotes,
} from './crm/crmNotes.js';
import {
  fieldTypesFromFieldsGet,
  MAIL_MESSAGE_FIELD_TYPES,
  normalizeCrmRecords,
  type FieldTypes,
} from './crm/crmReadResult.js';

export { MAIL_MESSAGE_ALLOWED_FIELDS, MAIL_MESSAGE_MODEL, MAIL_MESSAGE_QUERY_FIELDS } from './crm/crmNotes.js';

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
 * through the right scope guard without the model having to pass a scope
 * explicitly (they read `GENERIC_READ_SCOPES` only).
 */
export function scopeForModel(
  model: string,
  scopes: readonly OdooScope[] = SCOPE_ORDER,
): OdooScope | undefined {
  return scopes.find((scope) => ALLOWED_MODELS[scope].has(model));
}

/**
 * The scopes the MAIN connection reads (ADR 0421 §6). The `crm` scope is read
 * over the second connection, through `odoo.agentToolkit.crm`. The generic
 * tools read a subset of these, `GENERIC_READ_SCOPES`.
 */
export const MAIN_CONNECTION_SCOPES: readonly OdooScope[] = ['accounting', 'hr'];

/**
 * The scopes the generic `odoo_query` / `odoo_describe` tools read. HR is not
 * among them: HR records are read only through the HR toolkit, which the HR
 * plugin registers behind its access scope (ADR 0424), so the generic tools
 * must not offer a second way to the same data.
 */
export const GENERIC_READ_SCOPES: readonly OdooScope[] = ['accounting'];

/**
 * Whether `model` holds HR data: every `hr.*` model (also those outside the
 * HR whitelist, such as payslips) and every model of the HR whitelist.
 */
export function isHrModel(model: string): boolean {
  return model.startsWith('hr.') || ALLOWED_MODELS.hr.has(model);
}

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
    // Master data without personal data: what a path may name about a
    // partner's country or state (`partner_id.country_id.code`).
    'res.country',
    'res.country.state',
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
    // E2E finding B3: the internal log notes of an opportunity, read-only,
    // pinned to `crm.lead` records and to notes ({@link checkMailMessageRequest},
    // `crm/crmNotes.ts`). Messages and e-mails of the chatter are not read.
    'mail.message',
    'res.partner',
    'res.users',
    // Master data without personal data (also in the accounting scope).
    'res.country',
    'res.country.state',
    'res.currency',
  ]),
};

/**
 * The only `res.users` fields a request may name (in `fields`, the domain or
 * `order`) and the only ones a result keeps. A request for `res.users` must
 * name its `fields` for `read` / `search_read`, since Odoo returns every
 * readable field otherwise.
 */
export const RES_USERS_ALLOWED_FIELDS: ReadonlySet<string> = new Set(['id', 'name', 'display_name']);

/**
 * What a domain or `order` on `res.users` may name: `display_name` searches
 * the login as well, so it is readable in `fields` only.
 */
const RES_USERS_QUERY_FIELDS: ReadonlySet<string> = new Set(['id', 'name']);


/** The field allowlist of a model that has one (`res.users`, `mail.message`). */
export function allowedFieldsOf(model: string): ReadonlySet<string> {
  return model === 'mail.message' ? MAIL_MESSAGE_ALLOWED_FIELDS : RES_USERS_ALLOWED_FIELDS;
}

/** The methods a model allows: its own list (`res.users`, `mail.message`), else {@link ALLOWED_METHODS}. */
export function allowedMethodsOf(model: string): ReadonlySet<string> {
  if (model === 'mail.message') return MAIL_MESSAGE_ALLOWED_METHODS;
  if (model === 'res.users') return RES_USERS_ALLOWED_METHODS;
  return ALLOWED_METHODS;
}

/**
 * Methods allowed on `mail.message`. No `read`: ids can name a message of any
 * model, and only a domain can pin it to `crm.lead`. No `read_group`.
 */
const MAIL_MESSAGE_ALLOWED_METHODS: ReadonlySet<string> = new Set([
  'search',
  'search_read',
  'search_count',
  'fields_get',
]);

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
  // Identity documents and permits (Odoo 17+: document copies as binaries).
  'id_card',
  'driving_license',
  'has_work_permit',
  'visa_no',
]);

export type OdooCoreError =
  | { kind: 'method_not_allowed'; method: string }
  | { kind: 'model_not_allowed'; model: string; scope: OdooScope }
  | { kind: 'hr_red_line_field'; field: string }
  | { kind: 'field_not_allowed'; model: string; field: string }
  | { kind: 'domain_not_allowed'; model: string; reason: string }
  | { kind: 'filter_unavailable'; model: string };

export interface OdooExecuteArgs {
  scope: OdooScope;
  model: string;
  method: string;
  positionalArgs: unknown[];
  kwargs: Record<string, unknown>;
  /**
   * CRM `search_read` / `read` only: `false` leaves the `<field>_id` columns
   * of many2one fields out of the result (a table shows the names only).
   * Default `true`; other scopes and methods ignore it.
   */
  withIds?: boolean;
}

/**
 * Validates a request against the scope's whitelists + HR red-line rules and
 * runs it. Publishes EntityRefs on success (none for the HR scope or
 * `mail.message`, see `entityRefsOf`). Used by both the sub-agent toolkit
 * and (historically) the HTTP proxy route — single source of truth.
 */
export async function executeOdoo(
  args: OdooExecuteArgs,
  deps: {
    client: OdooClient;
    entityRefBus: EntityRefBus;
    responseCache?: OdooResponseCache;
    /** Payroll and private contacts out of the accounting scope
     *  (`accountingExclusions.ts`). Without it, an accounting read of an
     *  {@link EXCLUDING_MODELS} model is refused. */
    accountingFilter?: AccountingFilter;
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
  // Every scope: the keyword arguments of the method, `context` limited.
  const kwargsRefusal = refusedKwargs(args.method, args.kwargs);
  if (kwargsRefusal !== undefined) {
    return { ok: false, error: { kind: 'domain_not_allowed', model: args.model, reason: kwargsRefusal } };
  }
  const fieldsOf = schemaOf(args.scope, deps);
  // The CRM scope accepts the same request shape as the accounting scope
  // (allow-listed operators, plain domains, exact field forms); its paths
  // follow the target model: users by name only, other models only to who
  // the record is.
  let crmShape: Extract<RequestShape, { paths: string[] }> | undefined;
  if (args.scope === 'crm' && args.method !== 'fields_get') {
    const shape = requestShape(args);
    if ('refusal' in shape) return { ok: false, error: shape.refusal };
    const field = refusedCrmUserPath(shape.paths);
    if (field !== undefined) return { ok: false, error: { kind: 'field_not_allowed', model: args.model, field } };
    crmShape = shape;
  }
  if (args.scope === 'hr') {
    const violation = findRedLineFieldViolation(args.model, args.kwargs);
    if (violation !== undefined) {
      return { ok: false, error: { kind: 'hr_red_line_field', field: violation } };
    }
    // The red line holds for every path of the request (domain, fields,
    // groupings, aggregates, order), by the model each field belongs to;
    // a path leaves the HR models only to who the record is.
    if (args.method !== 'fields_get') {
      const shape = requestShape(args);
      if ('refusal' in shape) return { ok: false, error: shape.refusal };
      // Without `fields`, Odoo 16 `read_group` aggregates every numeric field.
      if (args.method === 'read_group' && !namesFields(args)) {
        return { ok: false, error: { kind: 'domain_not_allowed', model: args.model, reason: 'read_group needs `fields`: name the aggregates' } };
      }
      const refusal = await refusedRequestPaths(args, shape, fieldsOf, hrStep, isRedLineInRequest);
      if (refusal !== undefined) return { ok: false, error: refusal };
    }
  }
  if (args.model === 'res.users') {
    const refusal = checkResUsersRequest(args);
    if (refusal !== undefined) return { ok: false, error: refusal };
  }
  if (args.model === 'mail.message') {
    const refusal = checkMailMessageRequest(args);
    if (refusal !== undefined) return { ok: false, error: refusal };
  }
  // After the model's own rules, which need no schema: the CRM paths by
  // target model. `res.users` and `mail.message` have field allow-lists of
  // their own that name no relation into a closed model.
  if (crmShape !== undefined && !OWN_FIELD_RULES.has(args.model)) {
    const refusal = await refusedRequestPaths(args, crmShape, fieldsOf, crmStep);
    if (refusal !== undefined) return { ok: false, error: refusal };
  }
  let filteredGroups = false;
  if (args.scope === 'accounting' && args.method !== 'fields_get') {
    const refusal = await refusedAccountingPath(args, fieldsOf);
    if (refusal !== undefined) return { ok: false, error: refusal };
    if (EXCLUDING_MODELS.has(args.model)) {
      const filtered = await withAccountingFilter(args, deps);
      if ('error' in filtered) return { ok: false, error: filtered.error };
      args = filtered.request;
      filteredGroups = args.method === 'read_group';
    }
  }
  // Internal log notes only: the plugin adds the note pin and filters rows.
  let noteFilter: ((result: unknown) => unknown) | undefined;
  if (args.model === 'mail.message' && args.method !== 'fields_get') {
    const notes = await pinToNotes(args, deps.client);
    if (!notes.ok) return { ok: false, error: { kind: 'domain_not_allowed', model: args.model, reason: notes.reason } };
    args = notes.request;
    noteFilter = notes.filter;
  }

  // A read names its fields only in the result: the schema decides what it
  // may hold, so it is read before the request, and without it nothing is read.
  let resultFields: Record<string, unknown> | undefined;
  if ((args.method === 'read' || args.method === 'search_read') && !OWN_FIELD_RULES.has(args.model)) {
    resultFields = await fieldsOf(args.model);
    if (resultFields === undefined) {
      return { ok: false, error: { kind: 'domain_not_allowed', model: args.model, reason: 'its schema could not be read, so nothing was read' } };
    }
  }

  let result = await executeCached(args, deps);
  // A group's `__domain` repeats the filter's conditions, ids included.
  if (filteredGroups) result = withoutGroupDomains(result);
  if (args.scope === 'hr') {
    result = stripRedLineFields(args.model, result);
    if (args.model === 'hr.contract' && (args.method === 'read' || args.method === 'search_read')) {
      result = keepFields(result, HR_CONTRACT_FIELDS);
    }
  }
  if (args.model === 'res.users' && args.method !== 'fields_get') {
    result = keepFields(result, RES_USERS_ALLOWED_FIELDS);
  }
  // A many2one into a closed model (bank account, message …) keeps its id
  // only; a properties field is left out.
  if (resultFields !== undefined) result = withoutClosedValues(result, resultFields);
  if (args.scope === 'accounting' && resultFields !== undefined) result = withoutAccountingTotals(args.model, result);
  if (noteFilter !== undefined) {
    result = noteFilter(result);
  }
  if (args.scope === 'crm' && (args.method === 'search_read' || args.method === 'read')) {
    result = await readableCrmRecords(args.model, result, deps, args.withIds);
  }
  for (const ref of entityRefsOf(args, result)) {
    deps.entityRefBus.publish(ref);
  }
  return { ok: true, result };
}

/**
 * The entity refs a checked read publishes to the shared knowledge graph.
 * HR-scope reads publish none: the graph is not partitioned by access scope,
 * so a ref would carry an HR record's name past `hr.records` (ADR 0424,
 * ADR 0440). A message is no entity of the graph either: its chatter stays out.
 */
function entityRefsOf(args: Pick<OdooExecuteArgs, 'scope' | 'model' | 'method'>, result: unknown): EntityRef[] {
  if (args.scope === 'hr' || args.model === 'mail.message') return [];
  return extractOdooEntityRefs(args.model, args.method, result);
}

/** The `fields_get` attributes the schema reads; one cache line for every reader. */
export const SCHEMA_FIELDS_GET_ATTRIBUTES: readonly string[] = ['type', 'relation', 'string', 'help'];

type ExecuteDeps = { client: OdooClient; responseCache?: OdooResponseCache };

/**
 * Run one checked request, through the response cache when the call is
 * cacheable. The cache sits before red-line stripping, so a cached HR read
 * still runs through the strip on each hit: it never bypasses safety. Hot
 * transactional models (account.move etc.) are not cacheable.
 */
async function executeCached(
  args: Pick<OdooExecuteArgs, 'scope' | 'model' | 'method' | 'positionalArgs' | 'kwargs'>,
  deps: ExecuteDeps,
): Promise<unknown> {
  const cache = deps.responseCache;
  const key = {
    scope: args.scope,
    model: args.model,
    method: args.method,
    kwargs: args.kwargs,
    positionalArgs: args.positionalArgs,
  };
  const cacheable = cache !== undefined && isCacheable(args.model, args.method);
  if (cacheable) {
    const cached = cache.get(key);
    if (cached !== undefined) return cached;
  }
  const result = await deps.client.execute({
    model: args.model,
    method: args.method,
    positionalArgs: args.positionalArgs,
    kwargs: args.kwargs,
  });
  if (cacheable) cache.put(key, result);
  return result;
}

/**
 * The field types of a CRM model: fixed for `mail.message`, else from one
 * `fields_get` (response-cached, the same cache line as `odoo.schema@1`).
 * Empty when `fields_get` fails: then every value stays as Odoo sent it.
 */
async function crmFieldTypes(model: string, deps: ExecuteDeps): Promise<FieldTypes> {
  if (model === 'mail.message') return MAIL_MESSAGE_FIELD_TYPES;
  try {
    const raw = await executeCached(
      { scope: 'crm', model, method: 'fields_get', positionalArgs: [], kwargs: { attributes: [...SCHEMA_FIELDS_GET_ATTRIBUTES] } },
      deps,
    );
    return fieldTypesFromFieldsGet(raw);
  } catch {
    // The read itself succeeded; without types its values are passed on
    // unchanged (a raw `false` rather than a failed read).
    return new Map();
  }
}

/** E2E finding B7: unset values as `null`, HTML fields as plain text (`crm/crmReadResult.ts`). */
async function readableCrmRecords(
  model: string,
  result: unknown,
  deps: ExecuteDeps,
  withIds: boolean | undefined,
): Promise<unknown> {
  if (!Array.isArray(result) || result.length === 0) return result;
  return normalizeCrmRecords(result, await crmFieldTypes(model, deps), { withIds });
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
    for (const segment of field.split('.')) {
      if (HR_RED_LINE_FIELDS.has(segment)) return field;
    }
  }
  return undefined;
}

/**
 * The fields of `hr.contract` a request may name and a result keeps: the
 * contract's frame, not its pay (an allow-list, so a pay field a module adds
 * stays out).
 */
export const HR_CONTRACT_FIELDS: ReadonlySet<string> = new Set([
  'id', 'name', 'display_name', '__count', 'active', 'employee_id', 'department_id', 'job_id', 'company_id',
  'date_start', 'date_end', 'trial_date_end', 'state', 'kanban_state', 'contract_type_id',
  'resource_calendar_id', 'hr_responsible_id', 'create_date', 'write_date',
]);

/**
 * A red-line field, by name and the model it belongs to: the listed fields,
 * and fields named like pay (`*wage*`, `salary_*`, `*_yearly_cost*`,
 * `hourly_cost`), private, emergency or localized personnel data
 * (`private_*`, `emergency_*`, `l10n_*`); on Odoo 16 the employee's `phone`
 * (the private one).
 */
function isRedLineName(model: string, field: string): boolean {
  return (
    HR_RED_LINE_FIELDS.has(field) ||
    field.startsWith('private_') ||
    field.startsWith('emergency_') ||
    field.startsWith('l10n_') ||
    field.startsWith('salary_') ||
    field.includes('wage') ||
    field.includes('_yearly_cost') ||
    field === 'hourly_cost' ||
    (model === 'hr.employee' && field === 'phone')
  );
}

/** A red line in a request: a red-line field, or a contract field off the allow-list. */
function isRedLineInRequest(model: string, field: string): boolean {
  return isRedLineName(model, field) || (model === 'hr.contract' && !HR_CONTRACT_FIELDS.has(field));
}

/** A path step in the HR scope: on through HR models, who it is anywhere else. */
function hrStep(input: PathStepInput): PathStep {
  return ALLOWED_MODELS.hr.has(input.relation) ? 'on' : 'who';
}

/** A path step in the CRM scope: users by name only, on through CRM models, who it is anywhere else. */
function crmStep(input: PathStepInput): PathStep {
  if (input.relation === 'res.users') return 'who';
  return ALLOWED_MODELS.crm.has(input.relation) ? 'on' : 'who';
}

/** Drops the red-line fields of `model` from a result or a schema. */
export function stripRedLineFields(model: string, value: unknown): unknown {
  if (Array.isArray(value)) return value.map((v) => stripRedLineFields(model, v));
  if (typeof value === 'object' && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value)) {
      if (isRedLineName(model, key)) continue;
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
  const domains = [args.kwargs['domain'], args.kwargs['args'], args.method === 'read' ? undefined : args.positionalArgs[0]];
  for (const field of domains.flatMap((domain) => domainFields(domain))) {
    if (!RES_USERS_QUERY_FIELDS.has(firstSegment(field))) return refuse(field);
  }
  const orderField = refusedOrderField(args, RES_USERS_QUERY_FIELDS);
  return orderField === undefined ? undefined : refuse(orderField);
}

/**
 * The first field of the request's `order` (keyword, or positional:
 * search(domain, offset, limit, order), search_read(domain, fields, offset,
 * limit, order)) outside `allowed`, `'(order)'` for an order that is not a
 * string, or `undefined` when the order is fine. A dotted path counts by its
 * first segment, or is refused with `dotted: false`.
 */
function refusedOrderField(
  args: OdooExecuteArgs,
  allowed: ReadonlySet<string>,
  options: { readonly dotted: boolean } = { dotted: true },
): string | undefined {
  const positionalOrder =
    args.method === 'search' ? args.positionalArgs[3] : args.method === 'search_read' ? args.positionalArgs[4] : undefined;
  for (const order of [args.kwargs['order'], positionalOrder]) {
    if (order === undefined || order === null || order === false) continue;
    if (typeof order !== 'string') return '(order)';
    for (const part of order.split(',')) {
      const field = part.trim().split(/\s+/)[0] ?? '';
      if (field === '') continue;
      if (!options.dotted && field.includes('.')) return field;
      if (!allowed.has(firstSegment(field))) return field;
    }
  }
  return undefined;
}

/** A positive integer record id. */
function isRecordId(value: unknown): boolean {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

/**
 * `mail.message` in the CRM scope (E2E finding B3, ADR 0429): the internal
 * log notes of opportunities, nothing else. This checks what was asked for;
 * `crm/crmNotes.ts` then pins every domain to notes (`message_type =
 * 'comment'`, `subtype_id = mail.mt_note` resolved by xmlid) and filters the
 * rows.
 *
 * - methods {@link MAIL_MESSAGE_ALLOWED_METHODS} only;
 * - every request but `fields_get` has a domain (keyword or positional), and
 *   every domain it has is a plain conjunction (leaves, `'&'`; no `'|'`, no
 *   `'!'`) that pins `model = 'crm.lead'` and names the record(s) with
 *   `res_id = <id>` or `res_id in [<ids>]`; any other leaf on `model` or
 *   `res_id` is refused, so the pin cannot be widened; a leaf on
 *   `message_type` may only repeat `= 'comment'`, a leaf on `subtype_id` is
 *   refused (the plugin sets it);
 * - `fields` names only {@link MAIL_MESSAGE_ALLOWED_FIELDS}; domain and `order`
 *   only the narrower {@link MAIL_MESSAGE_QUERY_FIELDS} (no filter or sort on
 *   `body`, `author_id` …), all without dotted paths (no `author_id.email`);
 * - `search_read` names its `fields`; the result keeps only those fields and
 *   only notes of a `crm.lead` (`crm/crmNotes.ts`).
 */
function checkMailMessageRequest(args: OdooExecuteArgs): OdooCoreError | undefined {
  if (!MAIL_MESSAGE_ALLOWED_METHODS.has(args.method)) {
    return { kind: 'method_not_allowed', method: args.method };
  }
  if (args.method === 'fields_get') return undefined;
  const refuseField = (field: string): OdooCoreError => ({ kind: 'field_not_allowed', model: args.model, field });
  const refuseDomain = (reason: string): OdooCoreError => ({ kind: 'domain_not_allowed', model: args.model, reason });
  const domains = [args.kwargs['domain'], args.positionalArgs[0]].filter((d) => d !== undefined);
  if (domains.length === 0) return refuseDomain(PIN_REASON);
  for (const domain of domains) {
    if (!Array.isArray(domain)) return refuseDomain(PIN_REASON);
    let pinnedModel = false;
    let pinnedRecord = false;
    for (const term of domain) {
      if (term === '&') continue;
      if (!Array.isArray(term) || term.length !== 3 || typeof term[0] !== 'string') {
        return refuseDomain(`only a plain conjunction of conditions is allowed (no '|' or '!'); ${PIN_REASON}`);
      }
      const [field, operator, value] = term as [string, unknown, unknown];
      // Before the allowlist: the plugin's own pin gets its own reason.
      if (field === 'subtype_id') return refuseDomain(NOTES_ONLY_REASON);
      if (!MAIL_MESSAGE_QUERY_FIELDS.has(field)) return refuseField(field);
      if (field === 'model') {
        if (operator !== '=' || value !== MAIL_MESSAGE_MODEL) return refuseDomain(PIN_REASON);
        pinnedModel = true;
      } else if (field === 'res_id') {
        const one = operator === '=' && isRecordId(value);
        const some = operator === 'in' && Array.isArray(value) && value.length > 0 && value.every(isRecordId);
        if (!one && !some) return refuseDomain(PIN_REASON);
        pinnedRecord = true;
      } else if (field === 'message_type') {
        if (operator !== '=' || value !== NOTE_MESSAGE_TYPE) return refuseDomain(NOTES_ONLY_REASON);
      }
    }
    if (!pinnedModel || !pinnedRecord) return refuseDomain(PIN_REASON);
  }
  if (args.method === 'search_read') {
    const lists = [args.kwargs['fields'], args.positionalArgs[1]].filter((v) => v !== undefined);
    if (lists.length === 0) return refuseField('(all fields)');
    for (const list of lists) {
      if (!Array.isArray(list) || list.length === 0) return refuseField('(all fields)');
      for (const field of list) {
        if (typeof field !== 'string' || !MAIL_MESSAGE_ALLOWED_FIELDS.has(field)) return refuseField(String(field));
      }
    }
  }
  const orderField = refusedOrderField(args, MAIL_MESSAGE_QUERY_FIELDS, { dotted: false });
  return orderField === undefined ? undefined : refuseField(orderField);
}

const PIN_REASON = `the domain must contain ['model', '=', '${MAIL_MESSAGE_MODEL}'] and ['res_id', '=', <id>] or ['res_id', 'in', [<ids>]]`;

const NOTES_ONLY_REASON =
  'only internal log notes are readable; the plugin adds message_type = comment and the note subtype itself, so do not filter on message_type or subtype_id';


/** Fields of CRM-scope models that point to `res.users`. */
const CRM_USER_RELATIONS: ReadonlySet<string> = new Set([
  'user_id',
  'user_ids',
  'create_uid',
  'write_uid',
  'activity_user_id',
]);

/**
 * In the CRM scope a path may not reach past a user's name through a relation
 * (`user_id.login`, `create_uid.email` …), in a domain, `fields`, `groupby`,
 * an aggregate or `order`: that would read `res.users` fields the name-only
 * rule keeps closed. `user_id.name` / `user_id.display_name` / `user_id.id`
 * stay allowed. Returns the first refused path. A pre-check by field name
 * that answers before any schema read; the path rules by target model
 * (`crmStep`) decide the rest.
 */
function refusedCrmUserPath(paths: readonly string[]): string | undefined {
  for (const field of paths) {
    const segments = field.split('.');
    for (let i = 0; i < segments.length - 1; i += 1) {
      if (!CRM_USER_RELATIONS.has(segments[i] ?? '')) continue;
      const rest = segments.slice(i + 1);
      if (rest.length !== 1 || !RES_USERS_ALLOWED_FIELDS.has(rest[0] ?? '')) return field;
    }
  }
  return undefined;
}

/**
 * Totals Odoo computes over every journal item, the ones the accounting
 * filter leaves out included: a partner's balances and invoiced totals, a
 * cost centre's balance. The accounting scope neither names nor returns them;
 * sums come from `read_group` over the items it reads.
 */
function isAccountingTotal(model: string, field: string): boolean {
  if (model === 'res.partner') return PARTNER_TOTALS.has(field) || field.startsWith('total_');
  if (model === 'account.analytic.account') return ANALYTIC_ACCOUNT_TOTALS.has(field);
  return false;
}

const PARTNER_TOTALS: ReadonlySet<string> = new Set(['credit', 'debit']);
const ANALYTIC_ACCOUNT_TOTALS: ReadonlySet<string> = new Set(['balance', 'debit', 'credit']);

/** A read result without the accounting totals of `model`. */
function withoutAccountingTotals(model: string, result: unknown): unknown {
  if (!Array.isArray(result)) return result;
  return result.map((row) => {
    if (typeof row !== 'object' || row === null || Array.isArray(row)) return row;
    return Object.fromEntries(Object.entries(row as Record<string, unknown>).filter(([key]) => !isAccountingTotal(model, key)));
  });
}

/** Fields of a person's private or personnel data, wherever they sit. */
function isPersonnelField(segment: string): boolean {
  return HR_RED_LINE_FIELDS.has(segment) || segment.startsWith('private_') || segment.startsWith('emergency_')
    || PERSONNEL_FIELDS.has(segment);
}

/** HR fields the hr module adds outside the HR models (`res.users`, partners). */
const PERSONNEL_FIELDS = new Set<string>(['km_home_work', 'birthday', 'place_of_birth', 'country_of_birth', 'marital', 'spouse_complete_name', 'children', 'visa_no', 'work_permit_name']);

/** What a path into a model outside the accounting scope may still name: who it is. */
const OUTSIDE_SCOPE_KEEP = new Set<string>(['id', 'name', 'display_name']);

/**
 * The domain operators the accounting and CRM scopes accept. An allow-list: a
 * sub-domain (`any`, `not any`, and the unchecked `any!` / `not any!` of newer
 * Odoo versions) and any operator a later Odoo adds are refused.
 */
const ACCOUNTING_DOMAIN_OPERATORS: ReadonlySet<string> = new Set([
  '=', '!=', '<', '<=', '>', '>=', '=?',
  'like', 'not like', 'ilike', 'not ilike', '=like', 'not =like', '=ilike', 'not =ilike',
  'in', 'not in', 'child_of', 'parent_of',
]);

/** The logical operators of Odoo's prefix notation. */
const DOMAIN_LOGIC: ReadonlySet<string> = new Set(['&', '|', '!']);

const IDENT = '[A-Za-z_][A-Za-z0-9_]*';
const PATH = `${IDENT}(?:\\.${IDENT})*`;
/** A field path: `partner_id.name`. */
const FIELD_PATH_RE = new RegExp(`^${PATH}$`);
/** A `read_group` field: `amount`, `amount:sum` or `alias:agg(field)`. */
const AGGREGATE_RE = new RegExp(`^(?:(${PATH})|(${PATH}):${IDENT}|${IDENT}:${IDENT}\\((${PATH})\\))$`);
/** A `read_group` grouping: `partner_id` or `date:month`. */
const GROUPBY_RE = new RegExp(`^(${PATH})(?::${IDENT})?$`);
/** One part of an `order`: `date desc`, `name asc nulls last`. */
const ORDER_PART_RE = new RegExp(`^\\s*(${PATH})(?:\\s+(?:asc|desc))?(?:\\s+nulls\\s+(?:first|last))?\\s*$`, 'i');

/** A domain condition by its path and value. */
interface DomainLeaf {
  readonly path: string;
  readonly value: unknown;
}

type RequestShape =
  | { readonly paths: string[]; readonly leaves: readonly DomainLeaf[] }
  | { readonly refusal: OdooCoreError };

/** Why a domain is not one the accounting scope reads, or `undefined`. */
function refusedDomain(domain: unknown): string | undefined {
  if (!Array.isArray(domain)) return 'the domain must be a list of conditions';
  for (const term of domain) {
    if (typeof term === 'string' && DOMAIN_LOGIC.has(term)) continue;
    if (!Array.isArray(term) || term.length !== 3 || typeof term[0] !== 'string' || typeof term[1] !== 'string') {
      return "every condition must be [field, operator, value] or one of '&', '|', '!'";
    }
    if (!ACCOUNTING_DOMAIN_OPERATORS.has(term[1])) return `operator '${term[1]}' is not allowed here`;
    const value: unknown = term[2];
    if (Array.isArray(value) ? value.some((v) => typeof v === 'object' && v !== null) : typeof value === 'object' && value !== null) {
      return 'a condition value must be a scalar or a list of scalars';
    }
  }
  return undefined;
}

/** The domains of a request: keyword `domain`, Odoo <= 16 `args`, positional. */
function domainsOf(args: OdooExecuteArgs): unknown[] {
  const out: unknown[] = [];
  for (const key of ['domain', 'args']) if (key in args.kwargs) out.push(args.kwargs[key]);
  if (args.method !== 'read' && args.positionalArgs.length > 0) out.push(args.positionalArgs[0]);
  return out;
}

/** The positional slot of `fields`, `groupby` and `order` per method. */
const POSITIONAL = {
  search: { order: 3 },
  search_count: {},
  search_read: { fields: 1, order: 4 },
  read: { fields: 1 },
  read_group: { fields: 1, groupby: 2, order: 5 },
} as const satisfies Record<string, { fields?: number; groupby?: number; order?: number }>;

/**
 * The shape the accounting and CRM scopes accept, and every field path the request
 * names: domains (allow-listed operators, scalar values), `fields` (a field
 * path; in `read_group` also `field:agg` or `alias:agg(field)`), `groupby`
 * (`field` or `field:granularity`), `order` / `orderby` (`field [asc|desc]
 * [nulls first|last]`). Anything else is refused.
 */
function requestShape(args: OdooExecuteArgs): RequestShape {
  const refuse = (reason: string): RequestShape => ({ refusal: { kind: 'domain_not_allowed', model: args.model, reason } });
  const paths: string[] = [];
  const leaves: DomainLeaf[] = [];
  for (const domain of domainsOf(args)) {
    const reason = refusedDomain(domain);
    if (reason !== undefined) return refuse(reason);
    for (const term of domain as unknown[]) {
      if (!Array.isArray(term)) continue;
      paths.push(term[0] as string);
      leaves.push({ path: term[0] as string, value: term[2] });
    }
  }
  const slots: { fields?: number; groupby?: number; order?: number } = POSITIONAL[args.method as keyof typeof POSITIONAL] ?? {};
  const at = (slot: number | undefined): unknown[] => (slot !== undefined && args.positionalArgs.length > slot ? [args.positionalArgs[slot]] : []);
  const kw = (key: string): unknown[] => (key in args.kwargs ? [args.kwargs[key]] : []);
  const fieldRe = args.method === 'read_group' ? AGGREGATE_RE : FIELD_PATH_RE;
  for (const list of [...kw('fields'), ...at(slots.fields)]) {
    if (list === null || list === false) continue;
    if (!Array.isArray(list)) return refuse('`fields` must be a list of field names');
    for (const item of list) {
      const match = typeof item === 'string' ? fieldRe.exec(item) : null;
      if (!match) return refuse(`field '${String(item)}' is not a field name${args.method === 'read_group' ? ', field:agg or alias:agg(field)' : ''}`);
      paths.push(match[1] ?? match[2] ?? match[3] ?? item);
    }
  }
  for (const spec of [...kw('groupby'), ...at(slots.groupby)]) {
    const items = typeof spec === 'string' ? [spec] : spec;
    if (!Array.isArray(items)) return refuse('`groupby` must be a field name or a list of them');
    for (const item of items) {
      const match = typeof item === 'string' ? GROUPBY_RE.exec(item) : null;
      if (!match) return refuse(`grouping '${String(item)}' is not field or field:granularity`);
      paths.push(match[1] ?? item);
    }
  }
  for (const order of [...kw('order'), ...kw('orderby'), ...at(slots.order)]) {
    if (order === null || order === false || order === '') continue;
    if (typeof order !== 'string') return refuse('`order` must be a string');
    for (const part of order.split(',')) {
      const match = ORDER_PART_RE.exec(part);
      if (!match) return refuse(`order '${part.trim()}' is not 'field [asc|desc]'`);
      paths.push(match[1] ?? part);
    }
  }
  return { paths, leaves };
}

/**
 * The request with the accounting filter's conditions in front of each of its
 * domains (keyword `domain`, Odoo 16 `args`, positional), or, for `read`,
 * with its ids narrowed to the records the conditions keep. Conditions first:
 * an operator of the caller's domain cannot take them as its operand.
 */
async function withAccountingFilter(
  args: OdooExecuteArgs,
  deps: { client: OdooClient; accountingFilter?: AccountingFilter },
): Promise<{ readonly request: OdooExecuteArgs } | { readonly error: OdooCoreError }> {
  const unavailable = { error: { kind: 'filter_unavailable', model: args.model } } as const;
  if (deps.accountingFilter === undefined) return unavailable;
  let pins: readonly PinTerm[] | undefined;
  try {
    pins = await deps.accountingFilter.pinsFor(args.model);
  } catch {
    // The filter logs the cause on the server (`accountingExclusions.ts`);
    // the answer stays neutral.
    return unavailable;
  }
  if (pins === undefined || pins.length === 0) return { request: args };
  const terms = pins.map((term) =>
    typeof term === 'string' ? term : [term[0], term[1], Array.isArray(term[2]) ? [...term[2]] : term[2]],
  );
  if (args.method === 'read') {
    if ('ids' in args.kwargs) {
      return { error: { kind: 'domain_not_allowed', model: args.model, reason: 'pass the ids of read as its first argument' } };
    }
    const raw = args.positionalArgs[0];
    const ids = typeof raw === 'number' ? [raw] : raw;
    if (!Array.isArray(ids) || !ids.every((id) => typeof id === 'number' && Number.isInteger(id) && id > 0)) {
      return { error: { kind: 'domain_not_allowed', model: args.model, reason: 'the first argument of read must be a list of record ids' } };
    }
    const kept = await deps.client.execute({
      model: args.model,
      method: 'search',
      positionalArgs: [[['id', 'in', ids], ...terms]],
      kwargs: { context: { active_test: false } },
    });
    const keep = new Set(Array.isArray(kept) ? kept : []);
    return { request: { ...args, positionalArgs: [ids.filter((id) => keep.has(id)), ...args.positionalArgs.slice(1)] } };
  }
  const pinned = (domain: unknown): unknown[] => [...terms, ...(domain as unknown[])];
  const kwargs = { ...args.kwargs };
  let positionalArgs = [...args.positionalArgs];
  let placed = false;
  for (const key of ['domain', 'args']) {
    if (key in kwargs) {
      kwargs[key] = pinned(kwargs[key]);
      placed = true;
    }
  }
  if (positionalArgs.length > 0) {
    positionalArgs[0] = pinned(positionalArgs[0]);
    placed = true;
  }
  if (!placed) positionalArgs = [terms];
  return { request: { ...args, kwargs, positionalArgs } };
}

/** `read_group` rows without their `__domain`. */
function withoutGroupDomains(result: unknown): unknown {
  if (!Array.isArray(result)) return result;
  return result.map((row) => {
    if (typeof row !== 'object' || row === null || Array.isArray(row)) return row;
    const { __domain: _dropped, ...rest } = row as Record<string, unknown>;
    return rest;
  });
}

/**
 * x2many relations a path may follow into a model the accounting filter
 * narrows: the lines of a journal entry the filter kept. Any other x2many
 * path into such a model would reach records the filter leaves out.
 */
const FILTERED_X2MANY_KEEP: ReadonlySet<string> = new Set(['account.move.line_ids', 'account.move.invoice_line_ids']);

/**
 * ADR 0424 — the accounting scope reads no personnel data behind a relation.
 * Each dotted path is followed through the models its relations point to
 * (`fields_get`, response-cached): a path may run through accounting models
 * freely; once it reaches a model outside the accounting scope it may only
 * name who that is (`id`, `name`, `display_name`). A request outside the
 * accepted shape ({@link requestShape}: allow-listed operators only, so no
 * sub-domain), a relation that cannot be resolved, an x2many relation into a
 * model the accounting filter narrows (but a journal entry's own lines), and a
 * field named like private or personnel data are refused. Returns the first
 * refusal.
 */
async function refusedAccountingPath(args: OdooExecuteArgs, fieldsOf: FieldsOf): Promise<OdooCoreError | undefined> {
  const shape = requestShape(args);
  if ('refusal' in shape) return shape.refusal;
  return refusedRequestPaths(
    args,
    shape,
    fieldsOf,
    accountingStep,
    (owner, segment) => isPersonnelField(segment) || isAccountingTotal(owner, segment),
    'field_not_allowed',
  );
}

/**
 * The paths of a request against the scope's steps: the first refused path
 * (a field refused by `segment` counts as a red line in the HR scope), or a
 * domain condition on a relation the scope names only by who the record is
 * whose value is not record ids (a text there searches the target model by
 * its own rules).
 */
async function refusedRequestPaths(
  args: OdooExecuteArgs,
  shape: Extract<RequestShape, { paths: string[] }>,
  fieldsOf: FieldsOf,
  step: (input: PathStepInput) => PathStep,
  segment?: (owner: string, field: string) => boolean,
  fieldRefusal: 'hr_red_line_field' | 'field_not_allowed' = args.scope === 'hr' ? 'hr_red_line_field' : 'field_not_allowed',
): Promise<OdooCoreError | undefined> {
  const verdict = await checkPaths(args.model, shape.paths, fieldsOf, step, segment);
  if (verdict.refused !== undefined) {
    const { path, by } = verdict.refused;
    return by === 'field' && fieldRefusal === 'hr_red_line_field'
      ? { kind: 'hr_red_line_field', field: path }
      : { kind: 'field_not_allowed', model: args.model, field: path };
  }
  for (const leaf of shape.leaves) {
    // `display_name` searches more than the name on some models (e-mail, tax id, login).
    if (verdict.namesWho.has(leaf.path) && leaf.path.endsWith('.display_name')) {
      return {
        kind: 'domain_not_allowed',
        model: args.model,
        reason: `filter on '${leaf.path.slice(0, -'.display_name'.length)}.name' instead of its display_name`,
      };
    }
    if (verdict.endsOnRelation.get(leaf.path) === 'who' && !isRecordIdValue(leaf.value)) {
      return {
        kind: 'domain_not_allowed',
        model: args.model,
        reason: `'${leaf.path}' takes record ids here; filter on '${leaf.path}.name' to match a name`,
      };
    }
  }
  return undefined;
}

/** Models whose own field allow-list decides what a request names and a result holds. */
const OWN_FIELD_RULES: ReadonlySet<string> = new Set(['res.users', 'mail.message']);

/** Whether a request names its `fields` (keyword or positional), non-empty. */
function namesFields(args: OdooExecuteArgs): boolean {
  return [args.kwargs['fields'], args.positionalArgs[1]].some((list) => Array.isArray(list) && list.length > 0);
}

/**
 * Many2one fields of a model the accounting filter narrows whose target the
 * filter narrows by the same condition: a kept record points only to kept
 * records through them.
 */
const PINNED_RELATIONS: Readonly<Record<string, ReadonlySet<string>>> = {
  'account.move.line': new Set(['move_id', 'account_id', 'journal_id', 'partner_id']),
  'account.move': new Set(['journal_id', 'partner_id']),
  'account.payment': new Set(['move_id', 'journal_id', 'partner_id']),
  // `move_line_id` (`move_id` on Odoo 15): the filter keeps an analytic line
  // only without a journal item or with one outside a payroll entry.
  'account.analytic.line': new Set(['general_account_id', 'partner_id', 'move_line_id', 'move_id']),
};

/**
 * Of the {@link PINNED_RELATIONS}, those whose condition carries along a
 * chain of kept records: a record reached from a kept one through them is
 * kept as well. A partner is not among them (a journal entry's lines may
 * name other partners than the entry), so it goes on from the requested
 * record only.
 */
const CHAIN_RELATIONS: ReadonlySet<string> = new Set(['move_id', 'account_id', 'journal_id', 'general_account_id']);

/**
 * A path step in the accounting scope. Into a model the accounting filter
 * narrows, a path goes on only along relations the filter holds, from the
 * requested record or a record reached from it that way: the pinned
 * many2one fields ({@link PINNED_RELATIONS}; `partner_id` from the requested
 * record only) and a journal entry's own lines. Any other many2one there
 * names only who the record is, any other one2many / many2many is refused.
 * Through the other accounting models a path goes on; anywhere else it names
 * only who the record is.
 */
function accountingStep(input: PathStepInput): PathStep {
  if (!EXCLUDING_MODELS.has(input.relation)) return ALLOWED_MODELS.accounting.has(input.relation) ? 'on' : 'who';
  const kept = input.trail.every((model) => EXCLUDING_MODELS.has(model));
  if (isToMany(input.type)) {
    return kept && FILTERED_X2MANY_KEEP.has(`${input.from}.${input.field}`) ? 'on' : 'refuse';
  }
  const pinned = kept && PINNED_RELATIONS[input.from]?.has(input.field) === true;
  if (!pinned) return 'who';
  return input.index === 0 || CHAIN_RELATIONS.has(input.field) ? 'on' : 'who';
}

/** The fields of a model per request, response-cached: `relation` and `type` for the path rules. */
function schemaOf(scope: OdooScope, deps: ExecuteDeps): FieldsOf {
  const known = new Map<string, Promise<Record<string, unknown> | undefined>>();
  return (model) => {
    let fields = known.get(model);
    if (!fields) {
      fields = executeCached(
        { scope, model, method: 'fields_get', positionalArgs: [], kwargs: { attributes: [...SCHEMA_FIELDS_GET_ATTRIBUTES] } },
        deps,
      ).then(
        (value) => (typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined),
        () => undefined,
      );
      known.set(model, fields);
    }
    return fields;
  };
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

function keepFields(value: unknown, allowed: ReadonlySet<string>): unknown {
  if (Array.isArray(value)) return value.map((v) => keepFields(v, allowed));
  if (typeof value === 'object' && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value)) {
      if (allowed.has(key)) out[key] = v;
    }
    return out;
  }
  return value;
}
