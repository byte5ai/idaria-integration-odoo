/**
 * The HR red line holds for every path of a request in the HR scope: domain,
 * fields, groupings, aggregates and order, also behind a relation; and the
 * result never carries a red-line field.
 */
import { describe, it } from 'node:test';
import { strict as assert } from 'node:assert';
import { EntityRefBus } from '@idaria/plugin-api';
import { executeOdoo, type OdooClient } from '@idaria/integration-odoo';
import { turnContext } from './support/turnContext.js';

interface Sent {
  model: string;
  method: string;
  positionalArgs: unknown[];
  kwargs: Record<string, unknown>;
}

function recording(answer: unknown = []): { client: OdooClient; sent: Sent[] } {
  const sent: Sent[] = [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const client = { execute: async (req: Sent) => (sent.push(req), answer) } as any as OdooClient;
  return { client, sent };
}

const hr = (model: string, method: string, positionalArgs: unknown[], kwargs: Record<string, unknown> = {}) =>
  ({ scope: 'hr' as const, model, method, positionalArgs, kwargs });

const deps = (client: OdooClient) => ({
  client,
  entityRefBus: new EntityRefBus({ getCurrentTurnId: () => turnContext.currentTurnId() }),
});

describe('HR red line on every path of a request', () => {
  it('refuses a red-line field in a domain, an aggregate, a grouping and an order, before any request', async () => {
    const refused = [
      hr('hr.contract', 'search_count', [[['wage', '>', 5000]]]),
      hr('hr.contract', 'search_read', [], { domain: [['hourly_wage', '>', 30]], fields: ['name'] }),
      hr('hr.contract', 'search', [], { args: [['wage', '>', 5000]] }),
      hr('hr.contract', 'read_group', [[], ['total:sum(wage)'], ['department_id']]),
      hr('hr.contract', 'read_group', [], { domain: [], fields: ['total:max(wage)'], groupby: ['department_id'] }),
      hr('hr.contract', 'read_group', [[], ['wage:sum'], ['department_id']]),
      hr('hr.contract', 'read_group', [[], ['__count'], ['wage']]),
      hr('hr.contract', 'search_read', [[]], { fields: ['name'], order: 'wage desc' }),
      hr('hr.contract', 'read', [[1], ['name', 'wage']]),
      hr('hr.employee', 'search_count', [[['contract_id.wage', '>', 5000]]]),
      hr('hr.employee', 'search_count', [[['bank_account_id.acc_number', '=like', 'DE%']]]),
      hr('hr.employee', 'search_read', [[]], { fields: ['name', 'private_car_plate'] }),
      hr('hr.employee', 'search_count', [[['emergency_contact', '!=', false]]]),
      hr('hr.employee', 'search_count', [[['address_home_id.street', 'ilike', 'Musterweg']]]),
      hr('hr.employee', 'read_group', [[], ['__count'], ['address_home_id.city']]),
      hr('hr.leave', 'search_count', [[['employee_id.identification_id', '=', 'X']]]),
    ];
    for (const req of refused) {
      const { client, sent } = recording();
      const outcome = await executeOdoo(req, deps(client));
      assert.equal(outcome.ok, false, JSON.stringify(req));
      if (!outcome.ok) assert.equal(outcome.error.kind, 'hr_red_line_field', JSON.stringify(req));
      assert.deepEqual(sent, [], JSON.stringify(req));
    }
  });

  it('refuses a sub-domain and loose forms in the HR scope as in the others', async () => {
    const refused = [
      hr('hr.employee', 'search_count', [[['contract_ids', 'any', [['wage', '>', 5000]]]]]),
      hr('hr.employee', 'search_count', [[['contract_ids', 'any!', [['state', '=', 'open']]]]]),
      hr('hr.contract', 'read_group', [[], ['total:sum(wage) '], ['department_id']]),
    ];
    for (const req of refused) {
      const { client, sent } = recording();
      const outcome = await executeOdoo(req, deps(client));
      assert.equal(outcome.ok, false, JSON.stringify(req));
      assert.deepEqual(sent, []);
    }
  });

  it('passes ordinary HR reads, and who the home address partner is', async () => {
    const passed = [
      hr('hr.employee', 'search_read', [[['department_id.name', '=', 'Vertrieb']]], { fields: ['name', 'job_title'], order: 'name' }),
      hr('hr.leave', 'read_group', [[['state', '=', 'validate']], ['number_of_days:sum'], ['employee_id', 'date_from:month']]),
      hr('hr.contract', 'search_count', [[['state', '=', 'open']]]),
      hr('hr.employee', 'search_count', [[['address_home_id.name', 'ilike', 'Erika']]]),
    ];
    for (const req of passed) {
      const { client } = recording();
      const outcome = await executeOdoo(req, deps(client));
      assert.equal(outcome.ok, true, JSON.stringify(req));
    }
  });

  it('drops red-line fields from results, also those named like private or emergency data', async () => {
    const { client } = recording([{ id: 1, name: 'Erika Musterfrau', wage: 1, private_car_plate: 'X', emergency_phone: '1', job_title: 'Dev' }]);
    const outcome = await executeOdoo(hr('hr.employee', 'search_read', [[]], {}), deps(client));
    assert.equal(outcome.ok, true);
    if (outcome.ok) assert.deepEqual(outcome.result, [{ id: 1, name: 'Erika Musterfrau', job_title: 'Dev' }]);
    const contract = recording([{ id: 2, name: 'c', hourly_wage: 2, struct_id: 3 }]);
    const read = await executeOdoo(hr('hr.contract', 'search_read', [[]], {}), deps(contract.client));
    if (read.ok) assert.deepEqual(read.result, [{ id: 2, name: 'c' }]);
  });
});
