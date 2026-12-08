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

/** The longest field path a request may name. */
export const MAX_PATH_SEGMENTS = 6;

/** How the paths of a request fare. */
export interface PathVerdict {
  /** The first refused path; `by: 'field'` when a field itself is refused (a red line). */
  readonly refused?: { readonly path: string; readonly by: 'field' | 'relation' };
  /** Paths that end on a relation, with what the scope allows there. */
  readonly endsOnRelation: ReadonlyMap<string, PathStep>;
  /** Paths that name a record only by who it is (`user_id.name`). */
  readonly namesWho: ReadonlySet<string>;
}

function relationOf(definition: unknown): { readonly relation?: string; readonly type?: string } {
  if (typeof definition !== 'object' || definition === null) return {};
  const info = definition as Record<string, unknown>;
  return {
    ...(typeof info['relation'] === 'string' ? { relation: info['relation'] } : {}),
    ...(typeof info['type'] === 'string' ? { type: info['type'] } : {}),
  };
}

/**
 * Follows each path through the models its relations point to. `step`
 * decides each relation, the last one included; `segment` may refuse any
 * field by the model it belongs to (red lines). A relation `fields_get` does
 * not know, a model whose fields cannot be read, a closed model and a path
 * longer than {@link MAX_PATH_SEGMENTS} refuse the path.
 */
export async function checkPaths(
  root: string,
  paths: readonly string[],
  fieldsOf: FieldsOf,
  step: (input: PathStepInput) => PathStep,
  segment?: (owner: string, field: string) => boolean,
): Promise<PathVerdict> {
  const endsOnRelation = new Map<string, PathStep>();
  const namesWho = new Set<string>();
  const refuse = (path: string, by: 'field' | 'relation'): PathVerdict => ({ refused: { path, by }, endsOnRelation, namesWho });
  for (const raw of paths) {
    const segments = raw.split('.');
    if (segments.length > MAX_PATH_SEGMENTS) return refuse(raw, 'relation');
    let model = root;
    const trail: string[] = [root];
    for (let index = 0; index < segments.length; index += 1) {
      const field = segments[index] ?? '';
      if (segment?.(model, field) === true) return refuse(raw, 'field');
      const last = index === segments.length - 1;
      const fields = await fieldsOf(model);
      if (fields === undefined) return refuse(raw, 'relation');
      const { relation, type } = relationOf(fields[field]);
      // A properties field holds values of models its definition names, unchecked here.
      if (type === 'properties') return refuse(raw, 'relation');
      if (relation === undefined) {
        // A plain field ends the path; any other step needs a relation.
        if (last) break;
        return refuse(raw, 'relation');
      }
      if (isClosedInPaths(relation)) return refuse(raw, 'relation');
      const decision = step({ from: model, index, trail: [...trail], field, relation, type });
      if (decision === 'refuse') return refuse(raw, 'relation');
      if (last) {
        endsOnRelation.set(raw, decision);
        break;
      }
      if (decision === 'who') {
        const rest = segments.slice(index + 1);
        if (rest.length === 1 && WHO_IT_IS.has(rest[0] ?? '')) {
          namesWho.add(raw);
          break;
        }
        return refuse(raw, 'relation');
      }
      model = relation;
      trail.push(relation);
    }
  }
  return { endsOnRelation, namesWho };
}

/** Whether a condition value names records only by id (or none, or all). */
export function isRecordIdValue(value: unknown): boolean {
  const isId = (v: unknown): boolean => typeof v === 'number' && Number.isInteger(v);
  if (typeof value === 'boolean' || isId(value)) return true;
  return Array.isArray(value) && value.every(isId);
}

/**
 * A read result without what the scope cannot check: a many2one into a
 * closed model keeps its id only, a properties field is left out.
 */
export function withoutClosedValues(result: unknown, fields: Record<string, unknown>): unknown {
  if (!Array.isArray(result)) return result;
  const closed = new Set<string>();
  const properties = new Set<string>();
  for (const [name, definition] of Object.entries(fields)) {
    const { relation, type } = relationOf(definition);
    if (type === 'properties') properties.add(name);
    else if (relation !== undefined && isClosedInPaths(relation)) closed.add(name);
  }
  if (closed.size === 0 && properties.size === 0) return result;
  return result.map((row) => {
    if (typeof row !== 'object' || row === null || Array.isArray(row)) return row;
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(row as Record<string, unknown>)) {
      if (properties.has(key)) continue;
      out[key] = closed.has(key) && Array.isArray(value) && value.length === 2 && typeof value[1] === 'string' ? value[0] : value;
    }
    return out;
  });
}

export function isToMany(type: string | undefined): boolean {
  return type === 'one2many' || type === 'many2many';
}
