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

/** What `fields_get` answers: the relations a path follows. */
const HR_SCHEMA: Record<string, Record<string, { type: string; relation?: string }>> = {
  'hr.employee': {
    name: { type: 'char' },
    department_id: { type: 'many2one', relation: 'hr.department' },
    contract_id: { type: 'many2one', relation: 'hr.contract' },
    contract_ids: { type: 'one2many', relation: 'hr.contract' },
    bank_account_id: { type: 'many2one', relation: 'res.partner.bank' },
    address_home_id: { type: 'many2one', relation: 'res.partner' },
    work_contact_id: { type: 'many2one', relation: 'res.partner' },
    user_id: { type: 'many2one', relation: 'res.users' },
    slip_ids: { type: 'one2many', relation: 'hr.payslip' },
    message_ids: { type: 'one2many', relation: 'mail.message' },
  },
  'hr.contract': {
    name: { type: 'char' },
    employee_id: { type: 'many2one', relation: 'hr.employee' },
    department_id: { type: 'many2one', relation: 'hr.department' },
    message_ids: { type: 'one2many', relation: 'mail.message' },
  },
  'hr.leave': { employee_id: { type: 'many2one', relation: 'hr.employee' } },
  'hr.applicant': { name: { type: 'char' } },
  'hr.department': { name: { type: 'char' }, parent_id: { type: 'many2one', relation: 'hr.department' } },
  'res.partner': { name: { type: 'char' }, street: { type: 'char' }, bank_ids: { type: 'one2many', relation: 'res.partner.bank' } },
  'res.users': { name: { type: 'char' }, partner_id: { type: 'many2one', relation: 'res.partner' } },
};

function recording(answer: unknown = []): { client: OdooClient; sent: Sent[] } {
  const sent: Sent[] = [];
  const client = {
    execute: async (req: Sent) => {
      sent.push(req);
      return req.method === 'fields_get' ? (HR_SCHEMA[req.model] ?? {}) : answer;
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any as OdooClient;
  return { client, sent };
}

/** Record reads that reached Odoo (schema reads left out). */
const records = (sent: Sent[]): Sent[] => sent.filter((s) => s.method !== 'fields_get');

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
      hr('hr.leave', 'search_count', [[['employee_id.identification_id', '=', 'X']]]),
      // Pay-like, private and localized fields by their names; the employee's phone (Odoo 16).
      hr('hr.employee', 'search_read', [[]], { fields: ['name', 'hourly_cost'] }),
      hr('hr.applicant', 'search_count', [[['salary_expected', '>', 50000]]]),
      hr('hr.applicant', 'read_group', [[], ['x:avg(salary_proposed_extra)'], ['job_id']]),
      hr('hr.contract', 'read_group', [[], ['x:sum(final_yearly_costs)'], ['department_id']]),
      hr('hr.contract', 'search_count', [[['wage_on_signature', '>', 1]]]),
      hr('hr.employee', 'search_count', [[['l10n_de_tax_id', '!=', false]]]),
      hr('hr.employee', 'search_read', [[]], { fields: ['name', 'phone'] }),
      // hr.contract: only the contract's frame.
      hr('hr.contract', 'search_count', [[['notes', 'ilike', 'Gehalt']]]),
      hr('hr.employee', 'search_count', [[['contract_id.structure_type_id', '=', 1]]]),
    ];
    for (const req of refused) {
      const { client, sent } = recording();
      const outcome = await executeOdoo(req, deps(client));
      assert.equal(outcome.ok, false, JSON.stringify(req));
      if (!outcome.ok) assert.equal(outcome.error.kind, 'hr_red_line_field', JSON.stringify(req));
      assert.deepEqual(records(sent), [], JSON.stringify(req));
    }
  });

  it('follows a path by its target model: out of the HR models only to who it is, payslips, messages and bank accounts not at all', async () => {
    const refused = [
      hr('hr.employee', 'search_count', [[['address_home_id.street', 'ilike', 'Musterweg']]]),
      hr('hr.employee', 'read_group', [[], ['__count'], ['address_home_id.city']]),
      hr('hr.employee', 'search_count', [[['slip_ids.net_wage', '>', 1]]]),
      hr('hr.employee', 'search_count', [[['slip_ids.id', '=', 1]]]),
      hr('hr.contract', 'search_count', [[['message_ids.body', 'ilike', '5000']]]),
      hr('hr.employee', 'search_count', [[['work_contact_id.bank_ids.acc_number', '=like', 'DE%']]]),
      hr('hr.employee', 'search_count', [[['user_id.partner_id.bank_ids.acc_number', '=like', 'DE%']]]),
    ];
    for (const req of refused) {
      const { client, sent } = recording();
      const outcome = await executeOdoo(req, deps(client));
      assert.equal(outcome.ok, false, JSON.stringify(req));
      if (!outcome.ok) assert.ok(['field_not_allowed', 'hr_red_line_field'].includes(outcome.error.kind), JSON.stringify(req));
      assert.deepEqual(records(sent), [], JSON.stringify(req));
    }
  });

  it('refuses a text on a relation the HR scope names only by who it is, a closed relation at the end, and long paths', async () => {
    const refused = [
      hr('hr.employee', 'search_count', [[['address_home_id', '=ilike', '%@example.com']]]),
      hr('hr.employee', 'search_count', [[['user_id', '=like', 'adm%']]]),
      hr('hr.employee', 'search_read', [[]], { fields: ['name', 'bank_account_id'] }),
      hr('hr.employee', 'search_read', [[]], { fields: ['name', 'slip_ids'] }),
      hr('hr.leave', 'search_count', [[['employee_id.department_id.parent_id.parent_id.parent_id.parent_id.name', '=', 'x']]]),
    ];
    for (const req of refused) {
      const { client, sent } = recording();
      const outcome = await executeOdoo(req, deps(client));
      assert.equal(outcome.ok, false, JSON.stringify(req));
      assert.deepEqual(records(sent), [], JSON.stringify(req));
    }
    for (const req of [
      hr('hr.employee', 'search_count', [[['address_home_id', '=', 5]]]),
      hr('hr.employee', 'search_count', [[['department_id', 'ilike', 'Vertrieb']]]),
    ]) {
      const { client } = recording();
      assert.equal((await executeOdoo(req, deps(client))).ok, true, JSON.stringify(req));
    }
  });

  it('refuses read_group without fields (Odoo 16 would aggregate every numeric field)', async () => {
    for (const req of [
      hr('hr.contract', 'read_group', [[], [], ['employee_id']]),
      hr('hr.contract', 'read_group', [], { domain: [], groupby: ['employee_id'] }),
      hr('hr.applicant', 'read_group', [[], [], ['job_id']]),
    ]) {
      const { client, sent } = recording();
      const outcome = await executeOdoo(req, deps(client));
      assert.equal(outcome.ok, false, JSON.stringify(req));
      assert.deepEqual(records(sent), []);
    }
  });

  it('treats identity documents and permits as red lines', async () => {
    for (const field of ['id_card', 'driving_license', 'has_work_permit', 'visa_no']) {
      const { client } = recording();
      const outcome = await executeOdoo(hr('hr.employee', 'search_read', [[]], { fields: ['name', field] }), deps(client));
      assert.equal(outcome.ok, false, field);
      if (!outcome.ok) assert.equal(outcome.error.kind, 'hr_red_line_field', field);
    }
    const { client } = recording([{ id: 1, name: 'Erika Musterfrau', id_card: 'base64', visa_no: 'X', job_title: 'Dev' }]);
    const outcome = await executeOdoo(hr('hr.employee', 'read', [[1]], {}), deps(client));
    if (outcome.ok) assert.deepEqual(outcome.result, [{ id: 1, name: 'Erika Musterfrau', job_title: 'Dev' }]);
  });

  it('keeps only the frame of a contract in results', async () => {
    const { client } = recording([{ id: 2, name: 'c', state: 'open', notes: 'x', structure_type_id: [1, 'Angestellte'] }]);
    const outcome = await executeOdoo(hr('hr.contract', 'search_read', [[]], { fields: ['name', 'state'] }), deps(client));
    if (outcome.ok) assert.deepEqual(outcome.result, [{ id: 2, name: 'c', state: 'open' }]);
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
      hr('hr.employee', 'search_count', [[['user_id.name', 'ilike', 'Erika']]]),
      hr('hr.leave', 'search_count', [[['employee_id.department_id.name', '=', 'Vertrieb']]]),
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
