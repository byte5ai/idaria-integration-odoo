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
import { shieldView } from './support/shield.js';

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
    const out = await handler({ model: 'res.partner', fields: ['name', 'email', 'parent_id'] });
    const view = shieldView(out, ODOO_QUERY_PII_FIELDS);
    assert.ok(view, 'the shield recognises the envelope');
    assert.equal(view.rows.length, 2);
    // Every person column of the answer is a masked column, the rest is not.
    const columns = new Set(Object.keys(view.rows[0] ?? {}));
    for (const column of ['partner_id', 'email']) {
      assert.ok(columns.has(column), `${column} is a column of the answer`);
      assert.ok(view.masked.has(column), `${column} is masked`);
    }
    for (const column of ['name', 'amount_total']) {
      assert.ok(columns.has(column), `${column} is a column of the answer`);
      assert.ok(!view.masked.has(column), `${column} is not declared`);
    }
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

  it('never exceeds the limit, whatever the limit and the number of records', () => {
    const many = Array.from({ length: 5_000 }, (_, i) => ({ id: i, n: 'x'.repeat(i % 7) }));
    const head = { model: 'account.move', scope: 'accounting', count: many.length, truncated: false };
    // From the smallest limit the head fits in (about 100 characters).
    const limits = [10_011, 9_999, 1_000];
    for (let max = 120; max < 20_000; max += 97) limits.push(max);
    for (const max of limits) {
      const out = boundedEnvelopeJson(head, 'records', many, max);
      assert.ok(out.length <= max, `${String(out.length)} > ${String(max)}`);
      const parsed = JSON.parse(out) as { count: number; records: unknown[] };
      assert.equal(parsed.count, parsed.records.length);
    }
  });

  it('answers a search_read that returns no list as an error, not as no records', async () => {
    const handler = createOdooQueryHandler({ client: stubClient(() => ({ unexpected: true })), entityRefBus: newBus(), accountingFilter: NO_ACCOUNTING_FILTER });
    const out = await handler({ model: 'account.move', fields: ['name'] });
    assert.match(out, /^Error: odoo_unexpected_result/);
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
