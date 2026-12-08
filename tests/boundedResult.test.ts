import { describe, it } from 'node:test';
import { strict as assert } from 'node:assert';
import { EntityRefBus } from '@idaria/plugin-api';
import { boundedResultJson, createOdooExecuteTool } from '@idaria/integration-odoo';
import type { OdooClient } from '@idaria/integration-odoo';
import { schemaAnswer } from './support/schema.js';

// A shortened odoo_execute result must stay valid JSON of the same shape, so
// the declared piiFields paths still resolve (it used to be cut mid-string).

describe('boundedResultJson', () => {
  it('returns small results unchanged', () => {
    assert.equal(boundedResultJson([{ id: 1 }], 100), '[{"id":1}]');
  });

  it('keeps leading records of an array and appends one marker, within the limit', () => {
    const rows = Array.from({ length: 500 }, (_, i) => ({ id: i, partner_id: [i, `Partner ${String(i)}`] }));
    const out = boundedResultJson(rows, 5_000);
    assert.ok(out.length <= 5_000, String(out.length));
    const parsed = JSON.parse(out) as Array<Record<string, unknown>>;
    const marker = parsed[parsed.length - 1];
    assert.equal(marker?.['_truncated'], true);
    assert.equal(marker?.['total'], 500);
    assert.equal(marker?.['kept'], parsed.length - 1);
    assert.deepEqual(parsed[0], rows[0]);
  });

  it('keeps leading keys of an object (fields_get) and marks it', () => {
    const fields = Object.fromEntries(Array.from({ length: 400 }, (_, i) => [`f${String(i)}`, { type: 'char', string: 'x'.repeat(20) }]));
    const out = boundedResultJson(fields, 3_000);
    assert.ok(out.length <= 3_000);
    const parsed = JSON.parse(out) as Record<string, unknown>;
    assert.equal((parsed['_truncated'] as Record<string, unknown>)['total'], 400);
    assert.ok('f0' in parsed);
  });

  it('a single record larger than the limit leaves only the marker, still valid', () => {
    const out = boundedResultJson([{ id: 1, description: 'x'.repeat(10_000) }], 1_000);
    const parsed = JSON.parse(out) as unknown[];
    assert.equal(parsed.length, 1);
  });
});

describe('odoo_execute with a huge result', () => {
  it('answers valid JSON whose rows still carry partner_id tuples', async () => {
    const rows = Array.from({ length: 3_000 }, (_, i) => ({ id: i, name: `Lead ${String(i)}`, partner_id: [i, 'ACME GmbH'] }));
    const client = { execute: async ({ method }: { method: string }) => schemaAnswer(method, rows) } as unknown as OdooClient;
    const tool = createOdooExecuteTool('crm', { client, entityRefBus: new EntityRefBus() });
    const out = await tool.handle({ model: 'crm.lead', method: 'search_read', positional_args: [[]], kwargs: { fields: ['name', 'partner_id'] } });
    const parsed = JSON.parse(out) as Array<Record<string, unknown>>;
    assert.ok(out.length <= 60_000);
    assert.deepEqual(parsed[0]?.['partner_id'], [0, 'ACME GmbH']);
    assert.equal(parsed[parsed.length - 1]?.['_truncated'], true);
  });
});
