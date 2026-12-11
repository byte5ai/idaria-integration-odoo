import { strict as assert } from 'node:assert';

/**
 * What the Privacy Shield does with a tool result and its declarations, kept
 * as narrow as the kernel's code (byte5ai/idaria `harness-plugin-privacy-shield`,
 * `v4/datasetStore.ts` `expandEnvelope`, `isRecordArray`, `isEnvelopeScalar`
 * and `ENVELOPE_METADATA_KEYS`, `v4/declaredPii.ts` `declaredPiiColumns`): an
 * object with exactly one non-empty array of plain objects and only scalars
 * beside it is an envelope, its records are the rows (their top-level keys
 * the columns), and a declaration `<items>[].<column>[N]` masks `<column>`
 * whole, whatever its values are.
 *
 * Returns the rows and the masked column names, or undefined for no envelope.
 * Stricter than the kernel on purpose: every key beside the records must be
 * metadata (the kernel would copy another scalar onto every row as a column).
 * Only `<items>[].` paths are mapped; the tools tested here declare no `[].`
 * path.
 */
const METADATA_KEYS = new Set(['model', 'scope', 'count', 'total', 'truncated']);

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const isEnvelopeScalar = (v: unknown): boolean =>
  v === null ||
  ['string', 'number', 'boolean'].includes(typeof v) ||
  (Array.isArray(v) && v.length === 2 && typeof v[0] === 'number' && typeof v[1] === 'string');

export function shieldView(
  json: string,
  piiFields: ReadonlyArray<{ path: string }>,
): { rows: Array<Record<string, unknown>>; masked: Set<string> } | undefined {
  const parsed = JSON.parse(json) as unknown;
  if (!isPlainObject(parsed)) return undefined;
  const recordKeys = Object.keys(parsed).filter((k) => {
    const v = parsed[k];
    return Array.isArray(v) && v.length > 0 && v.every(isPlainObject);
  });
  if (recordKeys.length !== 1) return undefined;
  const itemsKey = recordKeys[0] as string;
  for (const [key, value] of Object.entries(parsed)) {
    if (key === itemsKey) continue;
    if (!isEnvelopeScalar(value)) return undefined;
    // A key that is no metadata would become a column of every row.
    assert.ok(METADATA_KEYS.has(key), `envelope key ${key} is shield metadata`);
  }
  const masked = new Set<string>();
  const prefix = `${itemsKey}[].`;
  for (const { path } of piiFields) {
    if (!path.startsWith(prefix)) continue;
    const column = path.slice(prefix.length).replace(/\[\d+\]$/, '');
    if (column.length > 0 && !column.includes('[')) masked.add(column);
  }
  return { rows: parsed[itemsKey] as Array<Record<string, unknown>>, masked };
}
