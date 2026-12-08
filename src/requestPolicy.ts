/**
 * What a read request may name, per scope.
 *
 *  - Keyword arguments: a fixed set per method; `context` carries only
 *    `lang`, `tz` and `active_test` ({@link refusedKwargs}).
 *  - Field paths: each dotted path is followed through the models its
 *    relations point to (`fields_get`). Per step the scope decides whether
 *    the path may go on, may only name who the related record is (`id`,
 *    `name`, `display_name`), or is refused ({@link refusedPath}). Some models
 *    no path enters in any scope: messages, attachments, bank accounts,
 *    payslips ({@link isClosedInPaths}).
 */

/** What a path may still name in a model it may not run through: who it is. */
export const WHO_IT_IS: ReadonlySet<string> = new Set(['id', 'name', 'display_name']);

/** The keyword arguments each read method takes. */
const METHOD_KWARGS: Readonly<Record<string, ReadonlySet<string>>> = {
  search: new Set(['domain', 'args', 'offset', 'limit', 'order', 'count', 'context']),
  search_count: new Set(['domain', 'args', 'limit', 'context']),
  search_read: new Set(['domain', 'fields', 'offset', 'limit', 'order', 'context']),
  read: new Set(['fields', 'context']),
  read_group: new Set(['domain', 'fields', 'groupby', 'offset', 'limit', 'orderby', 'lazy', 'context']),
  fields_get: new Set(['allfields', 'attributes', 'context']),
};

/** The context keys a request may set, with the type each takes. */
const CONTEXT_KEYS: Readonly<Record<string, 'string' | 'boolean'>> = {
  lang: 'string',
  tz: 'string',
  active_test: 'boolean',
};

/** Why the keyword arguments of a request are refused, or `undefined`. */
export function refusedKwargs(method: string, kwargs: Readonly<Record<string, unknown>>): string | undefined {
  const allowed = METHOD_KWARGS[method];
  if (allowed === undefined) return `method '${method}' takes no keyword arguments here`;
  for (const key of Object.keys(kwargs)) {
    if (!allowed.has(key)) return `keyword '${key}' is not allowed for ${method}`;
  }
  const context = kwargs['context'];
  if (context === undefined) return undefined;
  if (typeof context !== 'object' || context === null || Array.isArray(context)) return '`context` must be an object';
  for (const [key, value] of Object.entries(context)) {
    const type = CONTEXT_KEYS[key];
    if (type === undefined) return `context key '${key}' is not allowed (only ${Object.keys(CONTEXT_KEYS).join(', ')})`;
    if (typeof value !== type) return `context key '${key}' must be a ${type}`;
  }
  return undefined;
}

/** Models no path enters, in any scope. */
const CLOSED_IN_PATHS: ReadonlySet<string> = new Set([
  'mail.message',
  'mail.mail',
  'mail.tracking.value',
  'mail.followers',
  'mail.notification',
  'mail.activity',
  'ir.attachment',
  'res.partner.bank',
]);

export function isClosedInPaths(model: string): boolean {
  return CLOSED_IN_PATHS.has(model) || model.startsWith('hr.payslip');
}

/** What a scope allows one step of a path to do. */
export type PathStep = 'on' | 'who' | 'refuse';

export interface PathStepInput {
  /** The model the step starts from. */
  readonly from: string;
  /** The position of the step's field in the path (0 = on the requested model). */
  readonly index: number;
  /** The models the path ran through so far, the requested one first, `from` last. */
  readonly trail: readonly string[];
  readonly field: string;
  readonly relation: string;
  readonly type: string | undefined;
}

/** The fields of a model as `fields_get` answers (with `relation` and `type`), or `undefined`. */
export type FieldsOf = (model: string) => Promise<Record<string, unknown> | undefined>;

/**
 * The first path the scope refuses, or `undefined`. `step` decides each
 * relation; `segment` may refuse any field by the model it belongs to (red
 * lines). A relation `fields_get` does not know refuses the path.
 */
export async function refusedPath(
  root: string,
  paths: readonly string[],
  fieldsOf: FieldsOf,
  step: (input: PathStepInput) => PathStep,
  segment?: (owner: string, field: string) => boolean,
): Promise<string | undefined> {
  for (const raw of paths) {
    const segments = raw.split('.');
    let model = root;
    const trail: string[] = [root];
    for (let index = 0; index < segments.length; index += 1) {
      const field = segments[index] ?? '';
      if (segment?.(model, field) === true) return raw;
      if (index === segments.length - 1) break;
      const definition = (await fieldsOf(model))?.[field];
      const info = typeof definition === 'object' && definition !== null ? (definition as Record<string, unknown>) : undefined;
      const relation = typeof info?.['relation'] === 'string' ? info['relation'] : undefined;
      if (relation === undefined) return raw;
      const type = typeof info?.['type'] === 'string' ? info['type'] : undefined;
      if (isClosedInPaths(relation)) return raw;
      const decision = step({ from: model, index, trail: [...trail], field, relation, type });
      if (decision === 'refuse') return raw;
      if (decision === 'who') {
        const rest = segments.slice(index + 1);
        if (rest.length === 1 && WHO_IT_IS.has(rest[0] ?? '')) break;
        return raw;
      }
      model = relation;
      trail.push(relation);
    }
  }
  return undefined;
}

export function isToMany(type: string | undefined): boolean {
  return type === 'one2many' || type === 'many2many';
}
