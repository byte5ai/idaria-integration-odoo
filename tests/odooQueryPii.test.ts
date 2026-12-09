import { describe, it } from 'node:test';
import { strict as assert } from 'node:assert';
import { EntityRefBus } from '@idaria/plugin-api';
import {
  activate,
  boundedEnvelopeJson,
  createOdooExecuteTool,
  createOdooQueryHandler,
  ODOO_QUERY_PII_FIELDS,
  type OdooClient,
} from '@idaria/integration-odoo';
import { turnContext } from './support/turnContext.js';
import { NO_ACCOUNTING_FILTER } from './support/accountingFilter.js';
import { schemaAnswer } from './support/schema.js';

// Issue #22: `odoo_query` declares the person fields of its records from the
// same source as `odoo_execute`, and a shortened answer stays valid JSON whose
// declarations still apply.

const newBus = (): EntityRefBus =>
  new EntityRefBus({ getCurrentTurnId: () => turnContext.currentTurnId() });

function stubClient(rows: () => unknown): OdooClient {
  return {
    execute: async ({ method }: { method: string }) => schemaAnswer(method, rows()),
    version: async () => ({ server_version: '17.0', server_serie: '17.0' }),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any;
}

/**
 * What the privacy shield does with a tool result and its declarations, kept
 * as narrow as the kernel's code (byte5ai/idaria `harness-plugin-privacy-guard`,
 * `v4/datasetStore.ts` `expandEnvelope` and `ENVELOPE_METADATA_KEYS`,
 * `v4/declaredPii.ts` `declaredPiiColumns`): an object with exactly one array
 * of records and only metadata scalars beside it is an envelope, its records
 * are the rows, and a declaration `<items>[].<column>[N]` masks `<column>`.
 * Returns the rows and the masked column names, or undefined for no envelope.
 */
const SHIELD_METADATA_KEYS = new Set(['model', 'scope', 'count', 'total', 'truncated']);
function shieldView(
  json: string,
  piiFields: ReadonlyArray<{ path: string }>,
): { rows: Array<Record<string, unknown>>; masked: Set<string> } | undefined {
  const parsed = JSON.parse(json) as Record<string, unknown>;
  const recordKeys = Object.keys(parsed).filter(
    (k) => Array.isArray(parsed[k]) && (parsed[k] as unknown[]).length > 0,
  );
  if (recordKeys.length !== 1) return undefined;
  const itemsKey = recordKeys[0] as string;
  for (const key of Object.keys(parsed)) {
    if (key === itemsKey) continue;
    // A key that is no metadata would become a column of every row.
    assert.ok(SHIELD_METADATA_KEYS.has(key), `envelope key ${key} is shield metadata`);
  }
  const masked = new Set<string>();
  for (const { path } of piiFields) {
    const prefix = `${itemsKey}[].`;
    if (!path.startsWith(prefix)) continue;
    const column = path.slice(prefix.length).replace(/\[\d+\]$/, '');
    if (!column.includes('[')) masked.add(column);
  }
  return { rows: parsed[itemsKey] as Array<Record<string, unknown>>, masked };
}

describe('odoo_query piiFields (issue #22)', () => {
  it('declares every accounting odoo_execute field under records[]', () => {
    const execute = createOdooExecuteTool('accounting', {
      client: stubClient(() => []),
      entityRefBus: newBus(),
      accountingFilter: NO_ACCOUNTING_FILTER,
    });
    const expected = (execute.piiFields ?? []).map((f) => ({
      ...f,
      path: `records${f.path}`,
      idPath: `records${f.idPath}`,
    }));
    assert.ok(expected.length > 0);
    assert.deepEqual([...ODOO_QUERY_PII_FIELDS], expected);
    for (const field of ODOO_QUERY_PII_FIELDS) {
      assert.match(field.path, /^records\[\]\.[a-z0-9_]+(\[1\])?$/, field.path);
    }
  });

  it('a declared person field of a real answer is masked by the shield', async () => {
    const handler = createOdooQueryHandler({
      client: stubClient(() => [
        { id: 1, name: 'INV/001', partner_id: [7, 'Erika Beispiel'], email: 'erika@example.test', amount_total: 10 },
        { id: 2, name: 'INV/002', partner_id: [8, 'Max Muster'], email: 'max@example.test', amount_total: 20 },
      ]),
      entityRefBus: newBus(),
      accountingFilter: NO_ACCOUNTING_FILTER,
    });
    const out = await handler({ model: 'account.move', fields: ['name', 'partner_id', 'amount_total'] });
    const view = shieldView(out, ODOO_QUERY_PII_FIELDS);
    assert.ok(view, 'the shield recognises the envelope');
    assert.equal(view.rows.length, 2);
    assert.ok(view.masked.has('partner_id'), 'partner_id is declared');
    assert.ok(view.masked.has('email'), 'email is declared');
    assert.ok(!view.masked.has('name'));
    assert.ok(!view.masked.has('amount_total'));
  });

  it('activate() registers odoo_query with the declarations', async () => {
    const registered = new Map<string, unknown>();
    const config: Record<string, unknown> = {
      odoo_url: 'https://odoo.example.test',
      odoo_login: 'bot@example.test',
      odoo_generic_read_enabled: true,
    };
    const ctx = {
      agentId: '@idaria/integration-odoo',
      log: () => undefined,
      config: {
        get: (k: string) => config[k],
        require: (k: string) => {
          if (config[k] === undefined) throw new Error(`missing ${k}`);
          return config[k];
        },
      },
      secrets: { get: async () => 'key', require: async () => 'key', keys: async () => [] },
      http: { fetch: async () => new Response('{}') },
      status: { set: () => undefined, clear: () => undefined, report: () => undefined },
      tools: {
        register: (spec: { name: string }, _handler: unknown, options: unknown) => {
          registered.set(spec.name, options);
          return () => undefined;
        },
      },
      jobs: { register: () => () => undefined },
      services: {
        provide: () => () => undefined,
        get: (name: string) => (name === 'entityRefBus' ? newBus() : undefined),
        getOptional: () => undefined,
        has: () => false,
      },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any;
    const handle = await activate(ctx);
    const options = registered.get('odoo_query') as { piiFields?: unknown } | undefined;
    assert.ok(options, 'odoo_query is registered');
    assert.deepEqual(options.piiFields, ODOO_QUERY_PII_FIELDS);
    await handle.close?.();
  });
});

describe('odoo_query shortening (issue #22)', () => {
  const rows = Array.from({ length: 300 }, (_, i) => ({
    id: i,
    name: `INV/${String(i).padStart(4, '0')}`,
    partner_id: [i, `Partner ${String(i)}`],
    narration: 'x'.repeat(100),
  }));

  it('keeps small answers whole and unchanged', () => {
    const out = boundedEnvelopeJson({ model: 'account.move', scope: 'accounting', count: 1, truncated: false }, 'records', [rows[0]], 10_000);
    assert.deepEqual(JSON.parse(out), { model: 'account.move', scope: 'accounting', count: 1, truncated: false, records: [rows[0]] });
  });

  it('drops whole trailing records, stays valid JSON within the limit, declarations still apply', () => {
    const head = { model: 'account.move', scope: 'accounting', count: rows.length, truncated: false };
    const out = boundedEnvelopeJson(head, 'records', rows, 5_000);
    assert.ok(out.length <= 5_000, String(out.length));
    const parsed = JSON.parse(out) as { count: number; total: number; truncated: boolean; records: unknown[] };
    assert.equal(parsed.truncated, true);
    assert.equal(parsed.total, 300);
    assert.equal(parsed.count, parsed.records.length);
    assert.ok(parsed.records.length > 0 && parsed.records.length < 300);
    parsed.records.forEach((r, i) => assert.deepEqual(r, rows[i], 'a kept record is whole'));
    const view = shieldView(out, ODOO_QUERY_PII_FIELDS);
    assert.ok(view);
    assert.ok(view.masked.has('partner_id'));
  });

  it('the handler shortens a large read the same way', async () => {
    const big = Array.from({ length: 100 }, (_, i) => ({ id: i, name: 'y'.repeat(1_000), partner_id: [i, `Partner ${String(i)}`] }));
    const handler = createOdooQueryHandler({ client: stubClient(() => big), entityRefBus: newBus(), accountingFilter: NO_ACCOUNTING_FILTER });
    const out = await handler({ model: 'account.move', fields: ['name', 'partner_id'], limit: 100 });
    assert.ok(out.length <= 40_000, String(out.length));
    const parsed = JSON.parse(out) as { count: number; total: number; truncated: boolean; records: unknown[] };
    assert.equal(parsed.truncated, true);
    assert.equal(parsed.total, 100);
    assert.equal(parsed.count, parsed.records.length);
    assert.doesNotMatch(out, /…\[truncated/);
  });

  it('a single record over the limit leaves an empty record list, still valid', () => {
    const out = boundedEnvelopeJson({ model: 'account.move', scope: 'accounting', count: 1, truncated: false }, 'records', [{ id: 1, narration: 'x'.repeat(10_000) }], 1_000);
    const parsed = JSON.parse(out) as { count: number; total: number; records: unknown[] };
    assert.deepEqual(parsed.records, []);
    assert.equal(parsed.count, 0);
    assert.equal(parsed.total, 1);
  });
});
