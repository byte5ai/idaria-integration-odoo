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
 *   ({@link htmlToPlainText}).
 *
 * Column names stay as they are, so the declared `piiFields` paths and the
 * operator's `non_personal_fields` entries (`odoo_crm_execute:mail.message/body`)
 * still match. Accounting and HR results are not touched.
 *
 * No import of `odooCore`: it imports this module.
 */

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

function normalizeValue(value: unknown, type: string | undefined): unknown {
  if (type === undefined) return value;
  if (value === false && type !== 'boolean') return null;
  if (type === 'html' && typeof value === 'string') return htmlToPlainText(value);
  return value;
}

function normalizeRow(row: unknown, types: FieldTypes): unknown {
  if (typeof row !== 'object' || row === null || Array.isArray(row)) return row;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row as Record<string, unknown>)) {
    out[key] = normalizeValue(value, types.get(key));
  }
  return out;
}

/**
 * A CRM `search_read` / `read` result with unset values as `null` and HTML
 * fields as plain text. Anything but an array of records is returned as is.
 */
export function normalizeCrmRecords(result: unknown, types: FieldTypes): unknown {
  if (!Array.isArray(result)) return result;
  return result.map((row) => normalizeRow(row, types));
}

/** Tags whose content is no text: dropped with everything inside. */
const NON_TEXT_ELEMENTS = /<(script|style|head|title|template|noscript)\b[^>]*>[\s\S]*?<\/\1\s*>/gi;
const COMMENTS = /<!--[\s\S]*?(?:-->|$)/g;
const LINE_BREAK = /<br\b[^>]*>/gi;
/** Closing (or opening) a block element ends a line. */
const BLOCK_BOUNDARY =
  /<\/?(?:p|div|section|article|header|footer|blockquote|pre|h[1-6]|ul|ol|table|thead|tbody|tr|hr)\b[^>]*>/gi;
const LIST_ITEM_START = /<li\b[^>]*>/gi;
const LIST_ITEM_END = /<\/li\s*>/gi;
const TABLE_CELL_END = /<\/t[dh]\s*>/gi;
const ANY_TAG = /<\/?[a-zA-Z!?][^>]*>/g;
/** A tag cut off at the end of a broken body (`… <p class="x`). */
const UNCLOSED_TAG_AT_END = /<\/?[a-zA-Z!?][^>]*$/;
const ENTITY = /&(#[xX][0-9a-fA-F]{1,8}|#[0-9]{1,10}|[a-zA-Z][a-zA-Z0-9]{1,31});/g;

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  shy: '',
  auml: 'ä',
  ouml: 'ö',
  uuml: 'ü',
  Auml: 'Ä',
  Ouml: 'Ö',
  Uuml: 'Ü',
  szlig: 'ß',
  eacute: 'é',
  egrave: 'è',
  agrave: 'à',
  euro: '€',
  copy: '©',
  reg: '®',
  trade: '™',
  deg: '°',
  sect: '§',
  middot: '·',
  bull: '•',
  hellip: '…',
  ndash: '–',
  mdash: '—',
  laquo: '«',
  raquo: '»',
  lsquo: '‘',
  rsquo: '’',
  sbquo: '‚',
  ldquo: '“',
  rdquo: '”',
  bdquo: '„',
};

const REPLACEMENT_CHARACTER = '�';

function decodeEntity(match: string, body: string): string {
  if (body.startsWith('#')) {
    const hex = body[1] === 'x' || body[1] === 'X';
    const code = Number.parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10);
    const valid = Number.isInteger(code) && code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff);
    return valid ? String.fromCodePoint(code) : REPLACEMENT_CHARACTER;
  }
  return NAMED_ENTITIES[body] ?? match;
}

/**
 * HTML as plain text: paragraphs, block elements and `<br>` become line
 * breaks, list items start with `- `, every tag is removed (script and style
 * with their content), entities are decoded, blanks are folded and empty
 * lines dropped.
 * String work only: nothing is parsed into a DOM, nothing is fetched (an
 * `<img src>` or a link target is dropped with its tag). Broken HTML (an
 * unclosed tag or comment, a stray `<`) gives text, never an error.
 */
export function htmlToPlainText(html: string): string {
  const text = html
    .replace(COMMENTS, '')
    .replace(NON_TEXT_ELEMENTS, '')
    // Source line breaks are layout, as in a browser; tags set the lines.
    .replace(/\s+/g, ' ')
    .replace(LINE_BREAK, '\n')
    .replace(LIST_ITEM_START, '\n- ')
    .replace(LIST_ITEM_END, '\n')
    .replace(TABLE_CELL_END, ' ')
    .replace(BLOCK_BOUNDARY, '\n')
    .replace(ANY_TAG, '')
    .replace(UNCLOSED_TAG_AT_END, '')
    .replace(ENTITY, decodeEntity);
  return text
    .split('\n')
    .map((line) => line.replace(/[ \t ]+/g, ' ').trim())
    .join('\n')
    // `<p>a</p><p>b</p>` is two lines, not two lines with a blank between.
    .replace(/\n{2,}/g, '\n')
    .trim();
}
