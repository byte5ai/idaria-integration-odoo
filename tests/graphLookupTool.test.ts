import { describe, it } from 'node:test';
import { strict as assert } from 'node:assert';
import { buildOdooAgentToolkit, OdooEntitySync } from '@idaria/integration-odoo';
import { shieldView } from './support/shield.js';

// `query_graph` is a local copy of the kernel's `createGraphLookupTool`
// (`@idaria/fact-check`, then `@idaria/verifier`, ADR 0405). These tests pin the behaviour the copy has
// to keep: the scope lock, the per-scope model whitelists and the limit bounds.

interface FindCall {
  model: string;
  nameContains?: string;
  limit?: number;
}

function fakeGraph(
  rows: Array<Record<string, unknown>> = [],
  fail?: Error,
): { calls: FindCall[]; graph: { findEntities(opts: FindCall): Promise<Array<{ props: Record<string, unknown> }>> } } {
  const calls: FindCall[] = [];
  return {
    calls,
    graph: {
      async findEntities(opts: FindCall) {
        calls.push(opts);
        if (fail) throw fail;
        return rows.map((props) => ({ props }));
      },
    },
  };
}

const executeTool = {
  spec: {
    name: 'odoo_execute',
    description: 'stub',
    input_schema: { type: 'object' as const, properties: {}, required: [] },
  },
  async handle(): Promise<string> {
    return 'stub';
  },
};

function lookupTool(scope: 'accounting' | 'hr', graph: ReturnType<typeof fakeGraph>['graph']) {
  const toolkit = buildOdooAgentToolkit(scope, { executeTool, graph });
  assert.equal(toolkit.tools.length, 2);
  assert.equal(toolkit.tools[1], executeTool);
  const tool = toolkit.tools[0];
  assert.ok(tool);
  assert.equal(tool.spec.name, 'query_graph');
  return tool;
}

describe('query_graph (graph lookup tool)', () => {
  it('names the allowed models of its scope in the spec', () => {
    const hr = lookupTool('hr', fakeGraph().graph);
    assert.match(hr.spec.description, /Allowed models in the hr scope: hr.department, hr.employee\./);
    assert.match(hr.spec.description, /red-line-scrubbed/);
    assert.deepEqual(hr.spec.input_schema.required, ['model']);

    const accounting = lookupTool('accounting', fakeGraph().graph);
    assert.match(
      accounting.spec.description,
      /Allowed models in the accounting scope: account\.account, account\.journal, hr\.department, res\.currency, res\.partner\./,
    );
    assert.doesNotMatch(accounting.spec.description, /red-line-scrubbed/);
  });

  it('refuses a model outside its scope without reading the graph', async () => {
    const { calls, graph } = fakeGraph([{ id: 1, displayName: 'ACME' }]);
    const out = await lookupTool('hr', graph).handle({ model: 'res.partner' });
    assert.match(out, /^Error: model_not_allowed — res\.partner is not in the hr-scope graph whitelist/);
    assert.equal(calls.length, 0);
  });

  it('reads an allowed model with the default limit and drops bookkeeping keys', async () => {
    const { calls, graph } = fakeGraph([
      { system: 'odoo', model: 'hr.department', id: 3, displayName: 'Eng', managerName: 'Anna', empty: '', none: null },
    ]);
    const out = await lookupTool('hr', graph).handle({ model: 'hr.department', name_contains: 'En' });
    assert.deepEqual(calls, [{ model: 'hr.department', nameContains: 'En', limit: 25 }]);
    assert.deepEqual(JSON.parse(out), {
      model: 'hr.department',
      count: 1,
      entities: [{ id: 3, displayName: 'Eng', managerName: 'Anna' }],
    });
  });

  it('answers person models under `people` and declares their PII (privacy P1)', async () => {
    const { graph } = fakeGraph([
      { system: 'odoo', model: 'res.partner', id: 7, displayName: 'ACME GmbH', email: 'info@acme.example', vat: 'DE123' },
    ]);
    const tool = lookupTool('accounting', graph);
    const out = JSON.parse(await tool.handle({ model: 'res.partner' })) as Record<string, unknown>;
    // Synced fields are columns of the row, not a nested `extras` object (F3).
    assert.deepEqual(out['people'], [{ id: 7, displayName: 'ACME GmbH', email: 'info@acme.example', vat: 'DE123' }]);
    assert.equal(out['entities'], undefined);
    const declared = (tool.piiFields ?? []).map((f) => `${f.path}:${f.type ?? 'PERSON'}`);
    for (const expected of [
      'people[].displayName:PERSON',
      'people[].email:EMAIL',
      'people[].workEmail:EMAIL',
      'people[].workPhone:PHONE',
      'people[].vat:ORG',
      'entities[].managerName:PERSON',
    ]) {
      assert.ok(declared.includes(expected), expected);
    }
    // Journal / account / department names are not declared as persons.
    assert.ok(!declared.includes('entities[].displayName:PERSON'));
    // Every declaration names one column of the record array (Privacy Shield v4).
    for (const field of tool.piiFields ?? []) assert.match(field.path, /^(people|entities)\[\]\.[A-Za-z]+$/);
  });

  it('keeps an undeclared prop out of its own column: one declared object column, fail closed (#23)', async () => {
    const { graph } = fakeGraph([
      { system: 'odoo', model: 'hr.employee', id: 9, displayName: 'Erika Beispiel', jobTitle: 'Dev', mobile: '+49 170 0000000', privateNote: 'x' },
      { system: 'odoo', model: 'hr.employee', id: 10, displayName: 'Max Muster', workEmail: 'max@example.test' },
    ]);
    const tool = lookupTool('hr', graph);
    const out = JSON.parse(await tool.handle({ model: 'hr.employee' })) as { people: Array<Record<string, unknown>> };
    assert.deepEqual(out.people, [
      { id: 9, displayName: 'Erika Beispiel', jobTitle: 'Dev', otherFields: { mobile: '+49 170 0000000', privateNote: 'x' } },
      { id: 10, displayName: 'Max Muster', workEmail: 'max@example.test' },
    ]);
    // Through the shield's eyes: `people` is the record array, and every
    // column that holds an undeclared prop is a masked one. A declared column
    // is masked whatever an administrator's `non_personal_fields` entry says
    // (ADR 0091), so no entry (`…:hr.employee/otherFields`, `…/mobile`)
    // brings `mobile` out in clear.
    const view = shieldView(JSON.stringify(out), tool.piiFields ?? []);
    assert.ok(view, 'the shield recognises the envelope');
    assert.ok(view.masked.has('otherFields'));
    const listed = new Set(['id', 'displayName', 'jobTitle', 'workEmail']);
    for (const row of view.rows) {
      for (const column of Object.keys(row)) {
        assert.ok(listed.has(column) || view.masked.has(column), `column ${column} is listed or masked`);
      }
    }
    assert.ok(new Set((tool.piiFields ?? []).map((f) => f.path)).has('entities[].otherFields'));
  });

  it('an undeclared prop on a non-person model is folded the same way (#23)', async () => {
    const { graph } = fakeGraph([
      { system: 'odoo', model: 'account.journal', id: 4, displayName: 'Bank', code: 'BNK1', contactPerson: 'Erika Beispiel' },
    ]);
    const out = JSON.parse(await lookupTool('accounting', graph).handle({ model: 'account.journal' })) as { entities: unknown[] };
    assert.deepEqual(out.entities, [
      { id: 4, displayName: 'Bank', code: 'BNK1', otherFields: { contactPerson: 'Erika Beispiel' } },
    ]);
  });

  it('every field the entity sync writes is a column of its own, none lands in otherFields (#23 drift guard)', async () => {
    // Coupled to OdooEntitySync on purpose: a change there fails here loudly.
    // A full Odoo row per synced model, every field the sync reads set.
    const rows: Record<string, Record<string, unknown>> = {
      'res.partner': { id: 1, name: 'ACME', display_name: 'ACME GmbH', email: 'info@acme.example', vat: 'DE1', customer_rank: 1, supplier_rank: 1, is_company: true },
      'hr.employee': { id: 2, name: 'Erika Beispiel', work_email: 'e@example.test', work_phone: '+49 30 0', job_title: 'Dev', department_id: [3, 'Eng'] },
      'hr.department': { id: 3, name: 'Eng', complete_name: 'Eng', manager_id: [2, 'Erika Beispiel'] },
      'account.journal': { id: 4, name: 'Bank', code: 'BNK1', type: 'bank', currency_id: [1, 'EUR'] },
      'account.account': { id: 5, code: '1200', name: 'Bank', account_type: 'asset_cash', currency_id: [1, 'EUR'], deprecated: true },
      'res.currency': { id: 1, name: 'EUR', symbol: '€', rounding: 0.01, decimal_places: 2, active: false },
    };
    const ingested: Array<{ model: string; id: unknown; displayName: unknown; extras?: Record<string, unknown> }> = [];
    const client = {
      execute: async (req: { model: string; method: string; kwargs?: Record<string, unknown> }) => {
        const row = rows[req.model];
        if (req.method !== 'search_read' || !row || (req.kwargs?.['offset'] ?? 0) !== 0) return [];
        return [row];
      },
      version: async () => ({ server_version: '17.0' }),
    };
    const sync = new OdooEntitySync({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      odoo: client as any,
      graph: {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        ingestEntities: async (batch: any[]) => {
          ingested.push(...batch);
          return { entityIds: batch.map((_, i) => String(i)), inserted: batch.length, updated: 0, skipped: 0 };
        },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } as any,
      log: () => undefined,
    });
    await sync.syncAll();
    assert.deepEqual([...new Set(ingested.map((e) => e.model))].sort(), Object.keys(rows).sort());
    for (const entity of ingested) {
      assert.ok(Object.keys(entity.extras ?? {}).length > 0, entity.model);
      const props = { system: 'odoo', model: entity.model, id: entity.id, displayName: entity.displayName, ...entity.extras };
      const scope = entity.model === 'hr.employee' ? 'hr' : 'accounting';
      const out = JSON.parse(await lookupTool(scope, fakeGraph([props]).graph).handle({ model: entity.model })) as Record<string, Array<Record<string, unknown>>>;
      const row = (out['people'] ?? out['entities'])?.[0];
      assert.ok(row, entity.model);
      assert.equal(row['otherFields'], undefined, `${entity.model}: ${JSON.stringify(row['otherFields'])}`);
      for (const key of Object.keys(entity.extras ?? {})) assert.ok(key in row, `${entity.model}.${key}`);
    }
  });

  it('a synced field cannot overwrite id or displayName', async () => {
    const { graph } = fakeGraph([{ system: 'odoo', model: 'hr.employee', id: 9, displayName: 'Max', jobTitle: 'Dev' }]);
    const out = JSON.parse(await lookupTool('hr', graph).handle({ model: 'hr.employee' })) as { people: unknown[] };
    assert.deepEqual(out.people, [{ id: 9, displayName: 'Max', jobTitle: 'Dev' }]);
  });

  it('passes an explicit limit and omits nameContains when not given', async () => {
    const { calls, graph } = fakeGraph();
    await lookupTool('accounting', graph).handle({ model: 'res.partner', limit: 200 });
    assert.deepEqual(calls, [{ model: 'res.partner', limit: 200 }]);
  });

  it('rejects a limit outside 1..200 or a non-integer limit', async () => {
    for (const limit of [0, 201, 2.5]) {
      const { calls, graph } = fakeGraph();
      const out = await lookupTool('accounting', graph).handle({ model: 'res.partner', limit });
      assert.match(out, /^Error: invalid query_graph input — limit: /, `limit ${limit}`);
      assert.equal(calls.length, 0);
    }
  });

  it('rejects input without a model', async () => {
    const { calls, graph } = fakeGraph();
    const out = await lookupTool('hr', graph).handle({});
    assert.match(out, /^Error: invalid query_graph input — model: /);
    assert.equal(calls.length, 0);
  });

  it('reports a graph failure as a tool error', async () => {
    const { graph } = fakeGraph([], new Error('boom'));
    const out = await lookupTool('hr', graph).handle({ model: 'hr.employee' });
    assert.equal(out, 'Error: graph lookup failed — boom');
  });
});
