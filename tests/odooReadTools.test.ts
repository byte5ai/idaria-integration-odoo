import { describe, it } from 'node:test';
import { strict as assert } from 'node:assert';
import { EntityRefBus } from '@idaria/plugin-api';
import {
  scopeForModel,
  createOdooQueryHandler,
  createOdooDescribeHandler,
  createOdooVersionHandler,
} from '@idaria/integration-odoo';
import type { OdooClient, OdooReadToolDeps } from '@idaria/integration-odoo';
import { turnContext } from './support/turnContext.js';
import { NO_ACCOUNTING_FILTER } from './support/accountingFilter.js';
import { schemaAnswer } from './support/schema.js';

const newBus = (): EntityRefBus =>
  new EntityRefBus({ getCurrentTurnId: () => turnContext.currentTurnId() });

/** Stub OdooClient: routes execute() through a supplied impl + a fixed version. */
function stubClient(
  impl: (model: string, method: string, kwargs: Record<string, unknown>) => unknown,
): OdooClient {
  return {
    execute: async ({
      model,
      method,
      kwargs,
    }: {
      model: string;
      method: string;
      kwargs: Record<string, unknown>;
    }) => schemaAnswer(method, impl(model, method, kwargs)),
    version: async () => ({ server_version: '17.0', server_serie: '17.0' }),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any;
}

function deps(client: OdooClient): OdooReadToolDeps {
  return { client, entityRefBus: newBus(), accountingFilter: NO_ACCOUNTING_FILTER };
}

describe('scopeForModel', () => {
  it('maps accounting + hr models and rejects unknown ones', () => {
    assert.equal(scopeForModel('account.move'), 'accounting');
    assert.equal(scopeForModel('res.partner'), 'accounting');
    assert.equal(scopeForModel('hr.employee'), 'hr');
    assert.equal(scopeForModel('hr.leave'), 'hr');
    assert.equal(scopeForModel('ir.config_parameter'), undefined);
    assert.equal(scopeForModel('sale.order'), undefined);
  });
});

describe('odoo_query handler', () => {
  it('reads a whitelisted model and returns records', async () => {
    const handler = createOdooQueryHandler(
      deps(stubClient(() => [{ id: 1, name: 'INV/001' }])),
    );
    const out = await handler({ model: 'account.move', fields: ['name'], limit: 5 });
    const parsed = JSON.parse(out);
    assert.equal(parsed.model, 'account.move');
    assert.equal(parsed.scope, 'accounting');
    assert.equal(parsed.count, 1);
    assert.equal(parsed.records[0].name, 'INV/001');
  });

  it('rejects a model outside any whitelist before hitting Odoo', async () => {
    let called = false;
    const handler = createOdooQueryHandler(
      deps(
        stubClient(() => {
          called = true;
          return [];
        }),
      ),
    );
    const out = await handler({ model: 'ir.config_parameter' });
    assert.match(out, /model_not_allowed/);
    assert.equal(called, false, 'must not call Odoo for a non-whitelisted model');
  });

  it('reads no HR model: HR data goes through the HR toolkit only (ADR 0424)', async () => {
    let called = false;
    const handler = createOdooQueryHandler(
      deps(
        stubClient(() => {
          called = true;
          return [];
        }),
      ),
    );
    for (const model of ['hr.employee', 'hr.leave', 'hr.payslip', 'resource.calendar']) {
      const out = await handler({ model, fields: ['name'] });
      assert.match(out, /hr_model_not_available/, model);
    }
    assert.equal(called, false, 'no request left for Odoo');
  });
});

describe('odoo_query refusals', () => {
  it('answers a refused request with its reason, never with an empty result, and sends nothing', async () => {
    let called = false;
    const handler = createOdooQueryHandler(
      deps(
        stubClient(() => {
          called = true;
          return [];
        }),
      ),
    );
    const refused: Array<[Record<string, unknown>, RegExp]> = [
      [{ model: 'account.move', domain: [['state', 'IN', ['posted']]], fields: ['name'] }, /domain_not_allowed — account\.move: operator 'IN'/],
      [{ model: 'account.move', domain: [[1, '=', 1]], fields: ['name'] }, /domain_not_allowed/],
      [{ model: 'account.move', fields: ['name'], order: 'name desc, (select 1)' }, /domain_not_allowed — account\.move: order/],
      [{ model: 'res.partner', fields: ['private_email'] }, /field_not_allowed/],
    ];
    for (const [input, expected] of refused) {
      const out = await handler(input);
      assert.match(out, expected, JSON.stringify(input));
      assert.doesNotMatch(out, /"records"/);
    }
    assert.equal(called, false);
  });

  it('answers an unavailable accounting filter as such, not as no records', async () => {
    let called = false;
    const handler = createOdooQueryHandler({
      ...deps(
        stubClient((_model, method) => {
          if (method !== 'fields_get') called = true;
          return [];
        }),
      ),
      accountingFilter: { pinsFor: async () => { throw new Error('timeout'); } },
    });
    const out = await handler({ model: 'account.move', fields: ['name'] });
    assert.match(out, /accounting_filter_unavailable — account\.move/);
    assert.equal(called, false);
  });
});

describe('odoo_describe handler', () => {
  it('lists the whitelist with no model argument and makes no network call', async () => {
    let called = false;
    const handler = createOdooDescribeHandler(
      deps(
        stubClient(() => {
          called = true;
          return {};
        }),
      ),
    );
    const out = await handler({});
    const parsed = JSON.parse(out);
    assert.ok(Array.isArray(parsed.scopes));
    assert.deepEqual(parsed.scopes.map((s: { scope: string }) => s.scope), ['accounting']);
    assert.ok(!JSON.stringify(parsed).includes('hr.employee'));
    assert.equal(called, false);
  });

  it('describes no HR model', async () => {
    let called = false;
    const handler = createOdooDescribeHandler(
      deps(
        stubClient(() => {
          called = true;
          return {};
        }),
      ),
    );
    assert.match(await handler({ model: 'hr.employee' }), /hr_model_not_available/);
    assert.equal(called, false);
  });

  it('flattens fields_get for a given model', async () => {
    const handler = createOdooDescribeHandler(
      deps(
        stubClient((_m, method) => {
          assert.equal(method, 'fields_get');
          return {
            name: { string: 'Name', type: 'char' },
            amount_total: { string: 'Total', type: 'monetary' },
          };
        }),
      ),
    );
    const out = await handler({ model: 'account.move' });
    const parsed = JSON.parse(out);
    assert.equal(parsed.count, 2);
    const name = parsed.fields.find((f: { name: string }) => f.name === 'name');
    assert.equal(name.type, 'char');
    assert.equal(name.label, 'Name');
    assert.equal('relation' in name, false);
  });

  it('returns the target model of relational fields (byte5ai/idaria#1630 follow-up)', async () => {
    let asked: unknown;
    const handler = createOdooDescribeHandler(
      deps(
        stubClient((_m, _method, kwargs) => {
          asked = kwargs['attributes'];
          return {
            partner_id: { string: 'Partner', type: 'many2one', relation: 'res.partner' },
            line_ids: { string: 'Lines', type: 'one2many', relation: 'account.move.line' },
            name: { string: 'Name', type: 'char', relation: '' },
          };
        }),
      ),
    );
    const parsed = JSON.parse(await handler({ model: 'account.move' }));
    assert.ok(Array.isArray(asked) && asked.includes('relation'));
    const byName = (n: string) => parsed.fields.find((f: { name: string }) => f.name === n);
    assert.equal(byName('partner_id').relation, 'res.partner');
    assert.equal(byName('line_ids').relation, 'account.move.line');
    assert.equal('relation' in byName('name'), false);
  });
});

describe('odoo_version handler', () => {
  it('reports the server version', async () => {
    const handler = createOdooVersionHandler(deps(stubClient(() => [])));
    const out = await handler();
    const parsed = JSON.parse(out);
    assert.equal(parsed.server_version, '17.0');
  });
});
