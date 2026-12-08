import { describe, it } from 'node:test';
import { strict as assert } from 'node:assert';
import { buildOdooAgentToolkit } from '@idaria/integration-odoo';

// `query_graph` is a local copy of the kernel's `createGraphLookupTool`
// (`@idaria/verifier`, ADR 0405). These tests pin the behaviour the copy has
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
      { system: 'odoo', model: 'hr.department', id: 3, displayName: 'Eng', manager: 'Anna', empty: '', none: null },
    ]);
    const out = await lookupTool('hr', graph).handle({ model: 'hr.department', name_contains: 'En' });
    assert.deepEqual(calls, [{ model: 'hr.department', nameContains: 'En', limit: 25 }]);
    assert.deepEqual(JSON.parse(out), {
      model: 'hr.department',
      count: 1,
      entities: [{ id: 3, displayName: 'Eng', manager: 'Anna' }],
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
    // Every declaration names one column of the record array (privacy-guard v4).
    for (const field of tool.piiFields ?? []) assert.match(field.path, /^(people|entities)\[\]\.[A-Za-z]+$/);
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
