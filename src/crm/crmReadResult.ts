/**
 * Read results of the CRM scope, made readable for the agent (E2E finding
 * B7): Odoo answers an unset field with `false` whatever its type, and a note
 * text (`mail.message.body`) as HTML. In a `search_read` / `read` result of
 * the CRM scope:
 *
 * - `false` in a field whose type is known and not `boolean` becomes `null`
 *   ("Ansprechpartner: false" came from an empty `contact_name`); a `boolean`
 *   field keeps its `false`, a field of unknown type keeps its value;
 * - a string in a field of type `html` becomes plain text
 *   ({@link htmlToPlainText});
 * - a `many2one` pair `[14, "Azure Interior"]` becomes its display name in
 *   the field's own column and its record id in a column `<field>_id`
 *   (`partner_id: "Azure Interior"`, `partner_id_id: 14`); an unset one is
 *   `null` in both. A table (`deliver_data`) shows the name instead of the
 *   pair, and the agent keeps the id for the next query. The kernel builds a
 *   table's columns from the JSON keys of the rows (`columnsOf`,
 *   `middleware/src/triggers/dataActions.ts`) and has no label mapping, so
 *   every `<field>_id` would be a column of its own: a request with
 *   `with_ids: false` ({@link ReadableOptions}) leaves the id columns out and
 *   gives the names only.
 *
 * Every column Odoo returned keeps its name and holds the same field, so the
 * administrator's `non_personal_fields` entries (`odoo_crm_execute:crm.lead/stage_id`,
 * `odoo_crm_execute:mail.message/body`) still match; the declared `piiFields`
 * name the label columns (`odooToolkit.ts`). Accounting and HR results are
 * not touched.
 *
 * No import of `odooCore`: it imports this module.
 */

import { htmlToPlainText } from './htmlToPlainText.js';

/** Field name → Odoo field type (`char`, `many2one`, `boolean` …). */
export type FieldTypes = ReadonlyMap<string, string>;

/**
 * The types of the readable `mail.message` fields (`MAIL_MESSAGE_ALLOWED_FIELDS`).
 * Fixed in Odoo's `mail` module, so no `fields_get` round trip per note read.
 */
export const MAIL_MESSAGE_FIELD_TYPES: FieldTypes = new Map([
  ['id', 'integer'],
  ['date', 'datetime'],
  ['body', 'html'],
  ['subtype_id', 'many2one'],
  ['message_type', 'selection'],
  ['author_id', 'many2one'],
  ['model', 'char'],
  ['res_id', 'many2one_reference'],
]);

/** The field types of a `fields_get` answer; entries without a type are left out. */
export function fieldTypesFromFieldsGet(raw: unknown): FieldTypes {
  const types = new Map<string, string>();
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return types;
  for (const [name, attrs] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof attrs !== 'object' || attrs === null) continue;
    const type = (attrs as Record<string, unknown>)['type'];
    if (typeof type === 'string' && type.length > 0) types.set(name, type);
  }
  return types;
}

export interface ReadableOptions {
  /**
   * Whether a many2one field also gets its `<field>_id` column (default
   * `true`). `false` leaves it out, for a result shown as a table.
   */
  readonly withIds?: boolean;
}

/** The column of a many2one field's record id: `partner_id` → `partner_id_id`. */
export function many2oneIdColumn(field: string): string {
  return `${field}_id`;
}

function normalizeValue(value: unknown, type: string | undefined): unknown {
  if (type === undefined) return value;
  if (value === false && type !== 'boolean') return null;
  if (type === 'html' && typeof value === 'string') return htmlToPlainText(value);
  return value;
}

/** `[id, label]` → `{ label, id }`; an unset value → nulls; anything else → undefined. */
function many2oneParts(value: unknown): { label: string | null; id: number | null } | undefined {
  if (value === false || value === null) return { label: null, id: null };
  if (!Array.isArray(value) || value.length !== 2 || typeof value[0] !== 'number') return undefined;
  return { label: typeof value[1] === 'string' ? value[1] : null, id: value[0] };
}

function normalizeRow(row: unknown, types: FieldTypes, withIds: boolean): unknown {
  if (typeof row !== 'object' || row === null || Array.isArray(row)) return row;
  const record = row as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    const type = types.get(key);
    const parts = type === 'many2one' ? many2oneParts(value) : undefined;
    // A record that has a field of that name already keeps the pair.
    if (parts !== undefined && !(many2oneIdColumn(key) in record)) {
      out[key] = parts.label;
      if (withIds) out[many2oneIdColumn(key)] = parts.id;
      continue;
    }
    out[key] = normalizeValue(value, type);
  }
  return out;
}

/**
 * A CRM `search_read` / `read` result with unset values as `null`, HTML
 * fields as plain text and many2one pairs split into name and id. Anything
 * but an array of records is returned as is.
 */
export function normalizeCrmRecords(result: unknown, types: FieldTypes, options: ReadableOptions = {}): unknown {
  if (!Array.isArray(result)) return result;
  const withIds = options.withIds !== false;
  return result.map((row) => normalizeRow(row, types, withIds));
}
