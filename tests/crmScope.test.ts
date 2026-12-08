import { describe, it } from 'node:test';
import { strict as assert } from 'node:assert';
import { EntityRefBus } from '@idaria/plugin-api';
import {
  ALLOWED_MODELS,
  createOdooExecuteTool,
  createOdooQueryHandler,
  createOdooSchemaService,
  executeOdoo,
  scopeForModel,
  scopesForModel,
} from '@idaria/integration-odoo';
import type { OdooClient } from '@idaria/integration-odoo';
import { turnContext } from './support/turnContext.js';

// integration-odoo 0.9.0, ADR 0421: the CRM scope. Overlapping scopes must
// leave accounting/HR exactly as they were; `res.users` is name-only; the
// generic tools of the main connection never route into the CRM scope.

interface Call {
  model: string;
  method: string;
  positionalArgs: unknown[];
  kwargs: Record<string, unknown>;
}

const newBus = (): EntityRefBus =>
  new EntityRefBus({ getCurrentTurnId: () => turnContext.currentTurnId() });

function stubClient(impl: (call: Call) => unknown, calls: Call[] = []): OdooClient {
  return {
    execute: async (req: Call) => {
      calls.push(req);
      return impl(req);
    },
    getDb: async () => 'db',
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any;
}

describe('CRM scope — models and overlap', () => {
  it('lists the CRM models of ADR 0421', () => {
    assert.deepEqual([...ALLOWED_MODELS.crm].sort(), [
      'crm.lead',
      'crm.lost.reason',
      'crm.stage',
      'crm.tag',
      'crm.team',
      'mail.activity.type',
      'res.partner',
      'res.users',
    ]);
  });

  it('keeps res.partner primarily in accounting and every pre-0.9.0 model where it was', () => {
    assert.equal(scopeForModel('res.partner'), 'accounting');
    assert.deepEqual(scopesForModel('res.partner'), ['accounting', 'crm']);
    for (const model of ALLOWED_MODELS.accounting) assert.equal(scopeForModel(model), 'accounting');
    for (const model of ALLOWED_MODELS.hr) assert.equal(scopeForModel(model), 'hr');
    assert.equal(scopeForModel('crm.lead'), 'crm');
  });

  it('reads res.partner in the CRM scope and still in accounting', async () => {
    for (const scope of ['accounting', 'crm'] as const) {
      const outcome = await executeOdoo(
        { scope, model: 'res.partner', method: 'search_read', positionalArgs: [[]], kwargs: { fields: ['name'] } },
        { client: stubClient(() => [{ id: 1, name: 'ACME' }]), entityRefBus: newBus() },
      );
      assert.equal(outcome.ok, true, scope);
    }
  });

  it('never runs a write method in the CRM scope', async () => {
    for (const method of ['create', 'write', 'unlink', 'message_post', 'action_set_won', 'copy']) {
      const calls: Call[] = [];
      const outcome = await executeOdoo(
        { scope: 'crm', model: 'crm.lead', method, positionalArgs: [[1]], kwargs: {} },
        { client: stubClient(() => true, calls), entityRefBus: newBus() },
      );
      assert.equal(outcome.ok, false, method);
      if (!outcome.ok) assert.equal(outcome.error.kind, 'method_not_allowed');
      assert.equal(calls.length, 0, method);
    }
  });

  it('keeps accounting/HR scopes closed to CRM models', async () => {
    const outcome = await executeOdoo(
      { scope: 'accounting', model: 'crm.lead', method: 'search_read', positionalArgs: [[]], kwargs: {} },
      { client: stubClient(() => []), entityRefBus: newBus() },
    );
    assert.equal(outcome.ok, false);
    if (!outcome.ok) assert.equal(outcome.error.kind, 'model_not_allowed');
  });
});

describe('CRM scope — res.users is name-only', () => {
  const run = async (method: string, positionalArgs: unknown[], kwargs: Record<string, unknown>, result: unknown = []) => {
    const calls: Call[] = [];
    const outcome = await executeOdoo(
      { scope: 'crm', model: 'res.users', method, positionalArgs, kwargs },
      { client: stubClient(() => result, calls), entityRefBus: newBus() },
    );
    return { outcome, calls };
  };

  it('allows name reads and strips any other field from the answer', async () => {
    const { outcome } = await run('search_read', [[['name', 'ilike', 'max']]], { fields: ['id', 'name'] }, [
      { id: 2, name: 'Max', login: 'max@example.com', email: 'max@example.com' },
    ]);
    assert.equal(outcome.ok, true);
    if (outcome.ok) assert.deepEqual(outcome.result, [{ id: 2, name: 'Max' }]);
  });

  const refused: Array<[string, string, unknown[], Record<string, unknown>]> = [
    ['read without fields', 'read', [[2]], {}],
    ['search_read without fields', 'search_read', [[]], {}],
    ['login in fields', 'search_read', [[]], { fields: ['name', 'login'] }],
    ['login as positional fields', 'read', [[2], ['login']], {}],
    ['email in the domain', 'search', [[['email', '=', 'a@b.c']]], {}],
    ['dotted path in the domain', 'search_count', [[['partner_id.email', '=', 'a@b.c']]], {}],
    ['login in order', 'search', [[]], { order: 'login asc' }],
    ['login as positional order of search', 'search', [[], 0, 10, 'login asc'], {}],
    ['login as positional order of search_read', 'search_read', [[], ['name'], 0, 10, 'login'], {}],
  ];
  for (const [label, method, args, kwargs] of refused) {
    it(`refuses ${label} without calling Odoo`, async () => {
      const { outcome, calls } = await run(method, args, kwargs);
      assert.equal(outcome.ok, false);
      if (!outcome.ok) assert.equal(outcome.error.kind, 'field_not_allowed');
      assert.equal(calls.length, 0);
    });
  }

  it('refuses read_group on res.users', async () => {
    const { outcome, calls } = await run('read_group', [[], ['name'], ['login']], {});
    assert.equal(outcome.ok, false);
    if (!outcome.ok) assert.equal(outcome.error.kind, 'method_not_allowed');
    assert.equal(calls.length, 0);
  });
});

describe('CRM scope — no way past a user name through a relation', () => {
  for (const field of ['user_id.login', 'create_uid.email', 'write_uid.partner_id', 'activity_user_id.login', 'user_ids.login', 'user_id.partner_id.email']) {
    it(`refuses ${field} in a crm.lead domain`, async () => {
      const calls: Call[] = [];
      const outcome = await executeOdoo(
        { scope: 'crm', model: 'crm.lead', method: 'search_count', positionalArgs: [[[field, '=', 'x']]], kwargs: {} },
        { client: stubClient(() => 0, calls), entityRefBus: newBus() },
      );
      assert.equal(outcome.ok, false, field);
      if (!outcome.ok) assert.equal(outcome.error.kind, 'field_not_allowed');
      assert.equal(calls.length, 0);
    });
  }

  it('allows user_id.name and plain user_id', async () => {
    for (const field of ['user_id.name', 'user_id.display_name', 'user_id']) {
      const outcome = await executeOdoo(
        { scope: 'crm', model: 'crm.lead', method: 'search_count', positionalArgs: [[[field, '=', 'x']]], kwargs: {} },
        { client: stubClient(() => 0), entityRefBus: newBus() },
      );
      assert.equal(outcome.ok, true, field);
    }
  });

  it('leaves accounting domains unchanged', async () => {
    const outcome = await executeOdoo(
      { scope: 'accounting', model: 'account.move', method: 'search_count', positionalArgs: [[['invoice_user_id.login', '=', 'x']]], kwargs: {} },
      { client: stubClient(() => 0), entityRefBus: newBus() },
    );
    assert.equal(outcome.ok, true);
  });
});

describe('CRM scope — tools and schema', () => {
  it('odoo_query (main connection) does not route into the CRM scope', async () => {
    const calls: Call[] = [];
    const handler = createOdooQueryHandler({ client: stubClient(() => [], calls), entityRefBus: newBus() });
    const answer = await handler({ model: 'crm.lead' });
    assert.match(answer, /model_not_allowed/);
    assert.equal(calls.length, 0);
    assert.doesNotMatch(await handler({ model: 'res.partner' }), /model_not_allowed/);
  });

  it('the CRM odoo_execute annotates contact fields as PII', () => {
    const tool = createOdooExecuteTool('crm', { client: stubClient(() => []), entityRefBus: newBus() });
    const paths = (tool.piiFields ?? []).map((f) => `${f.path}:${f.type ?? 'PERSON'}`);
    for (const expected of [
      '[].partner_id[1]:PERSON',
      '[].user_id[1]:PERSON',
      '[].contact_name:PERSON',
      '[].email_from:EMAIL',
      '[].email:EMAIL',
      '[].phone:PHONE',
      '[].mobile:PHONE',
      '[].partner_name:ORG',
      '[].vat:ORG',
      '[].zip:ADDRESS',
      '[].city:ADDRESS',
      '[].create_uid[1]:PERSON',
      '[].activity_user_id[1]:PERSON',
    ]) {
      assert.ok(paths.includes(expected), expected);
    }
    assert.match(tool.spec.description, /crm scope/);
  });

  it('schema without the CRM connection lists no CRM-only model', () => {
    const svc = createOdooSchemaService({ client: stubClient(() => ({})), entityRefBus: newBus(), genericReadEnabled: false });
    const models = svc.listModels().map((m) => m.model);
    assert.ok(!models.includes('crm.lead'));
    assert.ok(!models.includes('res.users'));
  });

  it('schema with the CRM connection lists each model once and describes CRM models over it', async () => {
    const mainCalls: Call[] = [];
    const crmCalls: Call[] = [];
    const svc = createOdooSchemaService({
      client: stubClient(() => ({ name: { type: 'char' } }), mainCalls),
      entityRefBus: newBus(),
      genericReadEnabled: true,
      crm: { client: stubClient(() => ({ name: { type: 'char' } }), crmCalls), entityRefBus: newBus() },
    });
    const models = svc.listModels();
    const names = models.map((m) => m.model);
    assert.equal(new Set(names).size, names.length);
    assert.equal(models.find((m) => m.model === 'res.partner')?.scope, 'accounting');
    assert.equal(models.find((m) => m.model === 'crm.lead')?.scope, 'crm');
    assert.deepEqual(models.find((m) => m.model === 'crm.lead')?.tools, ['odoo_execute']);
    await svc.describeModel('crm.lead');
    await svc.describeModel('res.partner');
    assert.deepEqual(crmCalls.map((c) => c.model), ['crm.lead']);
    assert.deepEqual(mainCalls.map((c) => c.model), ['res.partner']);
  });
});

describe('odoo_execute PII declarations (privacy P3, P5)', () => {
  const declared = (scope: 'accounting' | 'hr') =>
    (createOdooExecuteTool(scope, { client: stubClient(() => []), entityRefBus: newBus() }).piiFields ?? []).map(
      (f) => `${f.path}:${f.type ?? 'PERSON'}`,
    );

  it('accounting covers bank account, commercial partner, analytic employee and partner contact data', () => {
    const paths = declared('accounting');
    for (const expected of [
      '[].partner_id[1]:PERSON',
      '[].commercial_partner_id[1]:PERSON',
      '[].employee_id[1]:PERSON',
      '[].partner_bank_id[1]:IBAN',
      '[].invoice_partner_display_name:PERSON',
      '[].email:EMAIL',
      '[].phone:PHONE',
      '[].mobile:PHONE',
      '[].street:ADDRESS',
      '[].vat:ORG',
      '[].zip:ADDRESS',
      '[].city:ADDRESS',
      '[].create_uid[1]:PERSON',
      '[].write_uid[1]:PERSON',
      '[].activity_user_id[1]:PERSON',
    ]) {
      assert.ok(paths.includes(expected), expected);
    }
  });

  it('hr covers managers, coaches, approvers and applicant contact data', () => {
    const paths = declared('hr');
    for (const expected of [
      '[].parent_id[1]:PERSON',
      '[].coach_id[1]:PERSON',
      '[].leave_manager_id[1]:PERSON',
      '[].first_approver_id[1]:PERSON',
      '[].second_approver_id[1]:PERSON',
      '[].hr_responsible_id[1]:PERSON',
      '[].partner_name:PERSON',
      '[].email_from:EMAIL',
      '[].partner_phone:PHONE',
      '[].work_email:EMAIL',
      '[].work_contact_id[1]:PERSON',
      '[].create_uid[1]:PERSON',
    ]) {
      assert.ok(paths.includes(expected), expected);
    }
  });
});

describe('HR red line: attendance PIN and badge barcode (F11)', () => {
  it('refuses to read pin or barcode and strips them from answers', async () => {
    for (const field of ['pin', 'barcode']) {
      const calls: Call[] = [];
      const outcome = await executeOdoo(
        { scope: 'hr', model: 'hr.employee', method: 'search_read', positionalArgs: [[]], kwargs: { fields: ['name', field] } },
        { client: stubClient(() => [], calls), entityRefBus: newBus() },
      );
      assert.equal(outcome.ok, false, field);
      if (!outcome.ok) assert.equal(outcome.error.kind, 'hr_red_line_field');
      assert.equal(calls.length, 0);
    }
    const outcome = await executeOdoo(
      { scope: 'hr', model: 'hr.employee', method: 'read', positionalArgs: [[1]], kwargs: {} },
      { client: stubClient(() => [{ id: 1, name: 'Max', pin: '4711', barcode: '0815' }]), entityRefBus: newBus() },
    );
    assert.equal(outcome.ok, true);
    if (outcome.ok) assert.deepEqual(outcome.result, [{ id: 1, name: 'Max' }]);
  });
});
