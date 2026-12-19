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
import { NO_ACCOUNTING_FILTER } from './support/accountingFilter.js';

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

/** What `fields_get` answers for the CRM models when a test's stub gives no schema. */
const CRM_SCHEMA: Record<string, Record<string, { type: string; relation?: string }>> = {
  'crm.lead': {
    name: { type: 'char' },
    user_id: { type: 'many2one', relation: 'res.users' },
    create_uid: { type: 'many2one', relation: 'res.users' },
    partner_id: { type: 'many2one', relation: 'res.partner' },
    stage_id: { type: 'many2one', relation: 'crm.stage' },
    team_id: { type: 'many2one', relation: 'crm.team' },
    tag_ids: { type: 'many2many', relation: 'crm.tag' },
    message_ids: { type: 'one2many', relation: 'mail.message' },
  },
  'crm.tag': { name: { type: 'char' } },
  'res.country': { code: { type: 'char' }, name: { type: 'char' } },
  'crm.team': { name: { type: 'char' }, member_ids: { type: 'many2many', relation: 'res.users' }, user_id: { type: 'many2one', relation: 'res.users' } },
  'res.partner': { name: { type: 'char' }, email: { type: 'char' }, bank_ids: { type: 'one2many', relation: 'res.partner.bank' }, country_id: { type: 'many2one', relation: 'res.country' } },
  'crm.stage': { name: { type: 'char' }, is_won: { type: 'boolean' } },
};

function stubClient(impl: (call: Call) => unknown, calls: Call[] = []): OdooClient {
  return {
    execute: async (req: Call) => {
      calls.push(req);
      const answer = impl(req);
      if (req.method === 'fields_get' && (typeof answer !== 'object' || answer === null || Array.isArray(answer))) {
        return CRM_SCHEMA[req.model] ?? {};
      }
      return answer;
    },
    getDb: async () => 'db',
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any;
}

describe('CRM scope — models and overlap', () => {
  it('lists the CRM models of ADR 0421 and the master data without personal data', () => {
    assert.deepEqual([...ALLOWED_MODELS.crm].sort(), [
      'crm.lead',
      'crm.lost.reason',
      'crm.stage',
      'crm.tag',
      'crm.team',
      'mail.activity.type',
      'mail.message',
      'res.country',
      'res.country.state',
      'res.currency',
      'res.partner',
      'res.users',
    ]);
    assert.equal(scopeForModel('res.country'), 'accounting');
    assert.deepEqual(scopesForModel('res.currency'), ['accounting', 'crm']);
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
        { client: stubClient(() => [{ id: 1, name: 'ACME' }]), entityRefBus: newBus(), accountingFilter: NO_ACCOUNTING_FILTER },
      );
      assert.equal(outcome.ok, true, scope);
    }
  });

  it('never runs a write method in the CRM scope', async () => {
    for (const method of ['create', 'write', 'unlink', 'message_post', 'action_set_won', 'copy']) {
      const calls: Call[] = [];
      const outcome = await executeOdoo(
        { scope: 'crm', model: 'crm.lead', method, positionalArgs: [[1]], kwargs: {} },
        { client: stubClient(() => true, calls), entityRefBus: newBus(), accountingFilter: NO_ACCOUNTING_FILTER },
      );
      assert.equal(outcome.ok, false, method);
      if (!outcome.ok) assert.equal(outcome.error.kind, 'method_not_allowed');
      assert.equal(calls.length, 0, method);
    }
  });

  it('keeps accounting/HR scopes closed to CRM models', async () => {
    const outcome = await executeOdoo(
      { scope: 'accounting', model: 'crm.lead', method: 'search_read', positionalArgs: [[]], kwargs: {} },
      { client: stubClient(() => []), entityRefBus: newBus(), accountingFilter: NO_ACCOUNTING_FILTER },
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
      { client: stubClient(() => result, calls), entityRefBus: newBus(), accountingFilter: NO_ACCOUNTING_FILTER },
    );
    return { outcome, calls };
  };

  it('reads display_name in fields', async () => {
    const { outcome } = await run('search_read', [[['name', 'ilike', 'max']]], { fields: ['id', 'display_name'] });
    assert.equal(outcome.ok, true);
  });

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
    // display_name searches the login as well: readable in fields only.
    ['display_name in the domain', 'search', [[['display_name', 'ilike', 'adm']]], {}],
    ['display_name in the Odoo 16 args', 'search', [], { args: [['display_name', '=like', 'adm%']] }],
    ['display_name in order', 'search_read', [[]], { fields: ['name'], order: 'display_name' }],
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
        { client: stubClient(() => 0, calls), entityRefBus: newBus(), accountingFilter: NO_ACCOUNTING_FILTER },
      );
      assert.equal(outcome.ok, false, field);
      if (!outcome.ok) assert.equal(outcome.error.kind, 'field_not_allowed');
      assert.equal(calls.length, 0);
    });
  }

  it('allows user_id.name and plain user_id by id, not a text on user_id (it would search logins)', async () => {
    for (const [field, value] of [['user_id.name', 'x'], ['user_id.id', 7], ['user_id', 7], ['user_id', false], ['user_id', [7, 8]]] as const) {
      const outcome = await executeOdoo(
        { scope: 'crm', model: 'crm.lead', method: 'search_count', positionalArgs: [[[field, '=', value]]], kwargs: {} },
        { client: stubClient(() => 0), entityRefBus: newBus(), accountingFilter: NO_ACCOUNTING_FILTER },
      );
      assert.equal(outcome.ok, true, `${field} ${JSON.stringify(value)}`);
    }
    // A text on user_id, or on its display_name, searches more than the name (the login).
    for (const leaf of [['user_id', '=like', 'adm%'], ['user_id.display_name', 'ilike', 'adm']]) {
      const text = await executeOdoo(
        { scope: 'crm', model: 'crm.lead', method: 'search_count', positionalArgs: [[leaf]], kwargs: {} },
        { client: stubClient(() => 0), entityRefBus: newBus(), accountingFilter: NO_ACCOUNTING_FILTER },
      );
      assert.equal(text.ok, false, JSON.stringify(leaf));
      if (!text.ok) assert.equal(text.error.kind, 'domain_not_allowed');
    }
  });

  it('the CRM user rule is the CRM scope\'s; accounting follows a path by its target model (ADR 0424)', async () => {
    const client = stubClient((call) =>
      call.method === 'fields_get' ? { invoice_user_id: { type: 'many2one', relation: 'res.users' } } : 0,
    );
    const byName = await executeOdoo(
      { scope: 'accounting', model: 'account.move', method: 'search_count', positionalArgs: [[['invoice_user_id.name', '=', 'x']]], kwargs: {} },
      { client, entityRefBus: newBus(), accountingFilter: NO_ACCOUNTING_FILTER },
    );
    assert.equal(byName.ok, true);
    const beyond = await executeOdoo(
      { scope: 'accounting', model: 'account.move', method: 'search_count', positionalArgs: [[['invoice_user_id.login', '=', 'x']]], kwargs: {} },
      { client, entityRefBus: newBus(), accountingFilter: NO_ACCOUNTING_FILTER },
    );
    assert.equal(beyond.ok, false);
  });
});

describe('CRM scope — the same request shape as the accounting scope', () => {
  const crm = (model: string, method: string, positionalArgs: unknown[], kwargs: Record<string, unknown> = {}) =>
    ({ scope: 'crm' as const, model, method, positionalArgs, kwargs });

  it('refuses operators off the allow-list, non-scalar values, non-list domains and loose field forms, before any request', async () => {
    const refused = [
      crm('crm.lead', 'search_count', [[['user_id', 'any!', [['name', '=', 'x']]]]]),
      crm('crm.lead', 'search_count', [[['partner_id', 'not any!', [['name', '=', 'x']]]]]),
      crm('crm.lead', 'search_count', [[['partner_id', 'any', [['name', '=', 'x']]]]]),
      crm('crm.lead', 'search_count', [[['partner_id', 'in', [['name', '=', 'x']]]]]),
      crm('crm.lead', 'search_count', ["[('name', '=', 'x')]"]),
      crm('crm.lead', 'search_count', [], { domain: null }),
      crm('crm.lead', 'read_group', [[], ['expected_revenue:sum'], ['stage_id:month:day']]),
      crm('crm.lead', 'search_read', [[]], { fields: ['name'], order: 'name desc, (select 1)' }),
    ];
    for (const req of refused) {
      const calls: Call[] = [];
      const outcome = await executeOdoo(req, { client: stubClient(() => [], calls), entityRefBus: newBus(), accountingFilter: NO_ACCOUNTING_FILTER });
      assert.equal(outcome.ok, false, JSON.stringify(req));
      if (!outcome.ok) assert.equal(outcome.error.kind, 'domain_not_allowed', JSON.stringify(req));
      assert.equal(calls.length, 0);
    }
  });

  it('refuses a path past a user name in aggregates, groupings and order as in domains', async () => {
    const refused = [
      crm('crm.lead', 'read_group', [[], ['total:sum(user_id.login)'], ['stage_id']]),
      crm('crm.lead', 'read_group', [[], ['expected_revenue:sum'], ['user_id.login']]),
      crm('crm.lead', 'search_read', [[]], { fields: ['name'], order: 'create_uid.login desc' }),
    ];
    for (const req of refused) {
      const outcome = await executeOdoo(req, { client: stubClient(() => []), entityRefBus: newBus(), accountingFilter: NO_ACCOUNTING_FILTER });
      assert.equal(outcome.ok, false, JSON.stringify(req));
      if (!outcome.ok) assert.equal(outcome.error.kind, 'field_not_allowed', JSON.stringify(req));
    }
  });

  it('follows a path by its target model: users and other models only to who they are, messages and bank accounts not at all', async () => {
    const refused = [
      crm('crm.lead', 'search_count', [[['team_id.member_ids.login', '=', 'x']]]),
      crm('crm.lead', 'search_count', [[['team_id.user_id.login', '=', 'x']]]),
      crm('crm.lead', 'search_count', [[['message_ids.body', 'ilike', 'x']]]),
      crm('crm.lead', 'search_count', [[['message_ids.id', '=', 1]]]),
      crm('crm.lead', 'search_count', [[['partner_id.bank_ids.acc_number', '=like', 'DE%']]]),
    ];
    for (const req of refused) {
      const outcome = await executeOdoo(req, { client: stubClient(() => []), entityRefBus: newBus(), accountingFilter: NO_ACCOUNTING_FILTER });
      assert.equal(outcome.ok, false, JSON.stringify(req));
      if (!outcome.ok) assert.equal(outcome.error.kind, 'field_not_allowed', JSON.stringify(req));
    }
    // A relation at the end of a path: a closed model never, a name-only one by id only.
    for (const req of [
      crm('crm.lead', 'search_count', [[['partner_id.bank_ids', '=like', 'DE89%']]]),
      crm('res.partner', 'search_count', [[['bank_ids', '=like', 'DE89%']]]),
      crm('res.partner', 'search_read', [[]], { fields: ['name', 'bank_ids'] }),
      crm('crm.lead', 'search_count', [[['team_id.member_ids', 'ilike', 'adm']]]),
    ]) {
      const outcome = await executeOdoo(req, { client: stubClient(() => []), entityRefBus: newBus(), accountingFilter: NO_ACCOUNTING_FILTER });
      assert.equal(outcome.ok, false, JSON.stringify(req));
    }
    const passed = [
      crm('crm.lead', 'search_count', [[['team_id.member_ids', 'in', [7]]]]),
      crm('crm.lead', 'search_count', [[['partner_id', 'ilike', 'Azure']]]),
      crm('crm.lead', 'search_count', [[['team_id.member_ids.name', 'ilike', 'Erika']]]),
      crm('crm.lead', 'search_count', [[['partner_id.email', '=ilike', '%@example.com']]]),
      crm('crm.lead', 'search_count', [[['partner_id.country_id.name', '=', 'Deutschland'], ['stage_id.is_won', '=', false]]]),
      // Countries, states and currencies are master data of the scope.
      crm('crm.lead', 'search_count', [[['partner_id.country_id.code', '=', 'DE']]]),
      crm('res.country', 'search_read', [[['code', 'in', ['DE', 'AT']]]], { fields: ['name', 'code'] }),
      crm('res.currency', 'search_read', [[]], { fields: ['name', 'symbol'] }),
      // The CRM agent's recipes: open opportunities, created by idaria.
      crm('crm.lead', 'search_read', [[['type', '=', 'opportunity'], ['stage_id.is_won', '=', false], ['tag_ids.name', '=', 'idaria']]], { fields: ['name'], order: 'date_deadline asc', limit: 50 }),
    ];
    for (const req of passed) {
      const outcome = await executeOdoo(req, { client: stubClient(() => []), entityRefBus: newBus(), accountingFilter: NO_ACCOUNTING_FILTER });
      assert.equal(outcome.ok, true, JSON.stringify(req));
    }
  });

  it('passes the accepted forms', async () => {
    const passed = [
      crm('crm.lead', 'search_count', [['|', ['name', 'ilike', 'x'], '!', ['stage_id', 'in', [1, 2]]]]),
      crm('crm.lead', 'read_group', [[['probability', '>=', 50]], ['expected_revenue:sum', 'total:sum(expected_revenue)'], ['stage_id', 'create_date:month']]),
      crm('crm.lead', 'search_read', [[['user_id.name', '=ilike', 'erika%']]], { fields: ['name'], order: 'create_date desc nulls last' }),
    ];
    for (const req of passed) {
      const outcome = await executeOdoo(req, { client: stubClient(() => []), entityRefBus: newBus(), accountingFilter: NO_ACCOUNTING_FILTER });
      assert.equal(outcome.ok, true, JSON.stringify(req));
    }
  });
});

describe('CRM scope — mail.message gives internal log notes of crm.lead only (E2E B3, ADR 0429)', () => {
  const NOTE_SUBTYPE = 2;
  const PIN = [['model', '=', 'crm.lead'], ['res_id', '=', 48]];
  const FIELDS = ['id', 'date', 'body', 'subtype_id', 'message_type', 'author_id', 'res_id'];
  const NOTE_PINS = [['message_type', '=', 'comment'], ['subtype_id', '=', NOTE_SUBTYPE]];
  const note = (id: number, extra: Record<string, unknown> = {}) => ({
    id,
    date: '2026-12-08 09:00:00',
    body: `<p>Notiz ${String(id)}</p>`,
    subtype_id: [NOTE_SUBTYPE, 'Note'],
    message_type: 'comment',
    author_id: [3, 'idaria CRM'],
    model: 'crm.lead',
    res_id: 48,
    ...extra,
  });
  /** One chatter as Odoo would hold it: a note, a message, a filed e-mail, a notification, a note on another model. */
  const CHATTER = [
    note(129),
    note(130, { subtype_id: [1, 'Discussions'], body: '<p>Nachricht an Follower</p>' }),
    note(131, { message_type: 'email', subtype_id: false, body: '<p>Mail vom Kunden</p>', email_from: 'kunde@example.com' }),
    note(132, { message_type: 'notification', subtype_id: [5, 'Opportunity Created'] }),
    note(133, { model: 'hr.employee', res_id: 48 }),
  ];
  const run = async (
    method: string,
    positionalArgs: unknown[],
    kwargs: Record<string, unknown>,
    result: unknown = [],
    opts: { subtypeRef?: unknown } = {},
  ) => {
    const calls: Call[] = [];
    const published: unknown[] = [];
    const client = stubClient((c) => {
      if (c.model !== 'ir.model.data') return result;
      if (opts.subtypeRef instanceof Error) throw opts.subtypeRef;
      return opts.subtypeRef ?? ['mail.message.subtype', NOTE_SUBTYPE];
    }, calls);
    const outcome = await executeOdoo(
      { scope: 'crm', model: 'mail.message', method, positionalArgs, kwargs },
      { client, entityRefBus: { publish: (ref) => published.push(ref) } },
    );
    const messageCalls = calls.filter((c) => c.model === 'mail.message');
    return { outcome, calls, messageCalls, published };
  };

  it('resolves mail.mt_note by its xmlid and pins every domain to notes', async () => {
    const { calls, messageCalls } = await run('search_read', [PIN], { fields: FIELDS, order: 'date desc', limit: 20 }, []);
    assert.deepEqual(calls[0], {
      model: 'ir.model.data',
      method: 'check_object_reference',
      positionalArgs: ['mail', 'mt_note'],
      kwargs: {},
    });
    assert.deepEqual(messageCalls[0]?.positionalArgs[0], [...PIN, ...NOTE_PINS]);
    assert.deepEqual(messageCalls[0]?.kwargs['fields'], [...FIELDS, 'model']);
    // search_count counts notes only: the pin is in the domain Odoo gets, not a row filter.
    const count = await run('search_count', [], { domain: PIN }, 1);
    assert.deepEqual(count.messageCalls[0]?.kwargs['domain'], [...PIN, ...NOTE_PINS]);
    assert.equal(count.outcome.ok && count.outcome.result, 1);
    const positionalCount = await run('search_count', [PIN], {}, 1);
    assert.deepEqual(positionalCount.messageCalls[0]?.positionalArgs, [[...PIN, ...NOTE_PINS]]);
    const ids = await run('search', [PIN, 0, 10], {}, [129]);
    assert.deepEqual(ids.messageCalls[0]?.positionalArgs, [[...PIN, ...NOTE_PINS], 0, 10]);
  });

  it('delivers only the note when the chatter also holds a message, an e-mail and a notification', async () => {
    const { outcome, published } = await run('search_read', [PIN], { fields: FIELDS }, CHATTER);
    assert.equal(outcome.ok, true);
    if (outcome.ok) {
      const { model: _model, ...expected } = note(129);
      void _model;
      // E2E B7: the note text arrives as plain text, many2one values as name + id.
      assert.deepEqual(outcome.result, [
        { ...expected, body: 'Notiz 129', subtype_id: 'Note', subtype_id_id: NOTE_SUBTYPE, author_id: 'idaria CRM', author_id_id: 3 },
      ]);
    }
    assert.deepEqual(published, [], 'messages are no graph entities');
  });

  it('returns only the fields asked for, also when it read more to check the rows', async () => {
    const { outcome, messageCalls } = await run('search_read', [PIN, ['body']], {}, CHATTER);
    assert.deepEqual(messageCalls[0]?.positionalArgs[1], ['body', 'model', 'message_type', 'subtype_id']);
    assert.equal(outcome.ok, true);
    if (outcome.ok) assert.deepEqual(outcome.result, [{ body: 'Notiz 129' }]);
  });

  it('allows several leads, a leading & and a repeated message_type = comment', async () => {
    const several = [['model', '=', 'crm.lead'], ['res_id', 'in', [19, 48]], ['message_type', '=', 'comment']];
    for (const [method, args, kwargs] of [
      ['search_read', [several, FIELDS], {}],
      ['search_read', [['&', ...PIN]], { fields: ['body'] }],
      ['fields_get', [], {}],
    ] as Array<[string, unknown[], Record<string, unknown>]>) {
      const { outcome } = await run(method, args, kwargs, []);
      assert.equal(outcome.ok, true, `${method} ${JSON.stringify(args)}`);
    }
  });

  for (const [label, subtypeRef] of [
    ['Odoo refuses the lookup', new Error('AccessError')],
    ['the xmlid names another model', ['res.partner', 2]],
    ['no id comes back', false],
  ] as Array<[string, unknown]>) {
    it(`reads nothing when the note subtype cannot be resolved: ${label}`, async () => {
      const { outcome, messageCalls } = await run('search_read', [PIN], { fields: ['body'] }, CHATTER, { subtypeRef });
      assert.equal(outcome.ok, false);
      if (!outcome.ok) assert.equal(outcome.error.kind, 'domain_not_allowed');
      assert.equal(messageCalls.length, 0);
    });
  }

  const refused: Array<[string, string, unknown[], Record<string, unknown>, string]> = [
    ['read by ids (any model)', 'read', [[129]], { fields: ['body'] }, 'method_not_allowed'],
    ['read_group', 'read_group', [PIN, ['id'], ['author_id']], {}, 'method_not_allowed'],
    ['no domain', 'search_read', [], { fields: ['body'] }, 'domain_not_allowed'],
    ['an empty domain', 'search_read', [[]], { fields: ['body'] }, 'domain_not_allowed'],
    ['no model pin', 'search_read', [[['res_id', '=', 48]]], { fields: ['body'] }, 'domain_not_allowed'],
    ['no record pin', 'search_read', [[['model', '=', 'crm.lead']]], { fields: ['body'] }, 'domain_not_allowed'],
    ['another model', 'search_read', [[['model', '=', 'hr.employee'], ['res_id', '=', 1]]], { fields: ['body'] }, 'domain_not_allowed'],
    ['a second model leaf', 'search_read', [[...PIN, ['model', '!=', 'x']]], { fields: ['body'] }, 'domain_not_allowed'],
    ['model in a list', 'search_read', [[['model', 'in', ['crm.lead', 'hr.employee']], ['res_id', '=', 1]]], { fields: ['body'] }, 'domain_not_allowed'],
    ['res_id not an id', 'search_read', [[['model', '=', 'crm.lead'], ['res_id', '>', 0]]], { fields: ['body'] }, 'domain_not_allowed'],
    ['res_id list with a non-id', 'search_read', [[['model', '=', 'crm.lead'], ['res_id', 'in', [1, '2']]]], { fields: ['body'] }, 'domain_not_allowed'],
    ['an OR widening the pin', 'search_read', [['|', ...PIN]], { fields: ['body'] }, 'domain_not_allowed'],
    ['a NOT', 'search_read', [['!', ['model', '=', 'crm.lead'], ['res_id', '=', 48]]], { fields: ['body'] }, 'domain_not_allowed'],
    ['a pinned keyword domain next to an open positional one', 'search_read', [[]], { domain: PIN, fields: ['body'] }, 'domain_not_allowed'],
    ['e-mails by message_type', 'search_read', [[...PIN, ['message_type', '=', 'email']]], { fields: ['body'] }, 'domain_not_allowed'],
    ['message_type in a list', 'search_read', [[...PIN, ['message_type', 'in', ['comment', 'email']]]], { fields: ['body'] }, 'domain_not_allowed'],
    ['a subtype of its own', 'search_read', [[...PIN, ['subtype_id', '=', 1]]], { fields: ['body'] }, 'domain_not_allowed'],
    ['without fields', 'search_read', [PIN], {}, 'field_not_allowed'],
    ['partner_ids in fields', 'search_read', [PIN], { fields: ['body', 'partner_ids'] }, 'field_not_allowed'],
    ['email_from in fields', 'search_read', [PIN, ['email_from']], {}, 'field_not_allowed'],
    ['attachment_ids in fields', 'search_read', [PIN], { fields: ['attachment_ids'] }, 'field_not_allowed'],
    ['a dotted path in the domain', 'search_count', [[...PIN, ['author_id.email', '=', 'a@b.c']]], {}, 'field_not_allowed'],
    ['another field in the domain', 'search_count', [[...PIN, ['email_from', '=', 'a@b.c']]], {}, 'field_not_allowed'],
    ['another field in order', 'search_read', [PIN], { fields: ['body'], order: 'email_from' }, 'field_not_allowed'],
    ['a dotted order', 'search_read', [PIN], { fields: ['body'], order: 'author_id.email' }, 'field_not_allowed'],
    // No oracle: a filter or sort on content or author answers without reading it.
    ['a body filter over search_count', 'search_count', [[...PIN, ['body', 'ilike', 'x']]], {}, 'field_not_allowed'],
    ['an author filter over search_count', 'search_count', [[...PIN, ['author_id', 'ilike', 'x']]], {}, 'field_not_allowed'],
    ['a body filter in a keyword domain', 'search', [], { domain: [...PIN, ['body', 'ilike', 'x']] }, 'field_not_allowed'],
    ['order by author_id', 'search_read', [PIN], { fields: ['body'], order: 'author_id' }, 'field_not_allowed'],
    ['order by body after an allowed field', 'search', [PIN], { order: 'date desc, body' }, 'field_not_allowed'],
    ['order by author_id as positional argument', 'search', [PIN, 0, 10, 'author_id'], {}, 'field_not_allowed'],
    ['order by subtype_id', 'search_read', [PIN], { fields: ['body'], order: 'subtype_id' }, 'field_not_allowed'],
  ];
  for (const [label, method, args, kwargs, kind] of refused) {
    it(`refuses ${label} without calling Odoo`, async () => {
      const { outcome, calls } = await run(method, args, kwargs);
      assert.equal(outcome.ok, false);
      if (!outcome.ok) assert.equal(outcome.error.kind, kind);
      assert.equal(calls.length, 0);
    });
  }

  it('allows id, date, model, res_id and message_type in domain and order', async () => {
    const domain = [...PIN, ['id', '>', 1], ['date', '>=', '2026-01-01'], ['message_type', '=', 'comment']];
    const { outcome } = await run('search_read', [domain], { fields: FIELDS, order: 'date desc, id, model, res_id, message_type' });
    assert.equal(outcome.ok, true);
  });

  it('stays closed in the accounting and HR scopes', async () => {
    for (const scope of ['accounting', 'hr'] as const) {
      const outcome = await executeOdoo(
        { scope, model: 'mail.message', method: 'search_read', positionalArgs: [PIN], kwargs: { fields: ['body'] } },
        { client: stubClient(() => []), entityRefBus: newBus(), accountingFilter: NO_ACCOUNTING_FILTER },
      );
      assert.equal(outcome.ok, false, scope);
    }
  });

  it('odoo_execute explains a refusal with the pin it needs', async () => {
    const tool = createOdooExecuteTool('crm', { client: stubClient(() => []), entityRefBus: newBus(), accountingFilter: NO_ACCOUNTING_FILTER });
    const answer = await tool.handle({ model: 'mail.message', method: 'search_read', positional_args: [[]], kwargs: { fields: ['body'] } });
    assert.match(answer, /domain_not_allowed/);
    assert.match(answer, /'model', '=', 'crm\.lead'/);
    const typeAnswer = await tool.handle({ model: 'mail.message', method: 'search_read', positional_args: [[...PIN, ['message_type', '=', 'email']]], kwargs: { fields: ['body'] } });
    assert.match(typeAnswer, /only internal log notes are readable/);
    const fieldAnswer = await tool.handle({ model: 'mail.message', method: 'search_read', positional_args: [PIN], kwargs: { fields: ['email_from'] } });
    assert.match(fieldAnswer, /field_not_allowed/);
    assert.match(fieldAnswer, /Allowed: id, date, body/);
    const oracleAnswer = await tool.handle({ model: 'mail.message', method: 'search_count', positional_args: [[...PIN, ['body', 'ilike', 'x']]] });
    assert.match(oracleAnswer, /field_not_allowed/);
    assert.match(oracleAnswer, /In the domain and `order` only: id, date, model, res_id, message_type\./);
    const readAnswer = await tool.handle({ model: 'mail.message', method: 'read', positional_args: [[129]], kwargs: { fields: ['body'] } });
    assert.match(readAnswer, /method_not_allowed — read\. Allowed on mail\.message: search, search_read, search_count, fields_get\./);
    assert.match(tool.spec.description, /internal log notes of a `crm\.lead` record \(opportunity or lead\), nothing else/);
  });
});

describe('CRM scope — tools and schema', () => {
  it('odoo_query (main connection) does not route into the CRM scope', async () => {
    const calls: Call[] = [];
    const handler = createOdooQueryHandler({ client: stubClient(() => [], calls), entityRefBus: newBus(), accountingFilter: NO_ACCOUNTING_FILTER });
    const answer = await handler({ model: 'crm.lead' });
    assert.match(answer, /model_not_allowed/);
    assert.equal(calls.length, 0);
    assert.doesNotMatch(await handler({ model: 'res.partner' }), /model_not_allowed/);
  });

  it('odoo_execute outside the HR scope refuses an HR model with hr_model_not_available and the HR-tools pointer', async () => {
    for (const scope of ['crm', 'accounting'] as const) {
      const calls: Call[] = [];
      const tool = createOdooExecuteTool(scope, { client: stubClient(() => [], calls), entityRefBus: newBus(), accountingFilter: NO_ACCOUNTING_FILTER });
      for (const model of ['hr.employee', 'hr.payslip']) {
        const answer = await tool.handle({ model, method: 'search_read' });
        assert.match(answer, /^Error: hr_model_not_available — /, `${scope} ${model}`);
        assert.match(answer, /Use the Odoo HR tools\./);
        assert.doesNotMatch(answer, /whitelist/);
      }
      assert.match(await tool.handle({ model: 'stock.picking', method: 'search_read' }), /^Error: model_not_allowed/);
      assert.equal(calls.length, 0);
    }
  });

  it('the CRM odoo_execute annotates contact fields as PII', () => {
    const tool = createOdooExecuteTool('crm', { client: stubClient(() => []), entityRefBus: newBus(), accountingFilter: NO_ACCOUNTING_FILTER });
    const paths = (tool.piiFields ?? []).map((f) => `${f.path}:${f.type ?? 'PERSON'}`);
    for (const expected of [
      '[].partner_id:PERSON',
      '[].user_id:PERSON',
      '[].contact_name:PERSON',
      '[].email_from:EMAIL',
      '[].email:EMAIL',
      '[].phone:PHONE',
      '[].mobile:PHONE',
      '[].partner_name:ORG',
      '[].vat:ORG',
      '[].zip:ADDRESS',
      '[].city:ADDRESS',
      '[].create_uid:PERSON',
      '[].activity_user_id:PERSON',
      '[].author_id:PERSON',
      // Review of #25: person-bearing many2one fields and free-text person/e-mail fields.
      '[].parent_id:PERSON',
      '[].default_user_id:PERSON',
      '[].partner_assigned_id:PERSON',
      '[].referred:PERSON',
      '[].email_cc:EMAIL',
    ]) {
      assert.ok(paths.includes(expected), expected);
    }
    // E2E B7: CRM many2one values are split into name and `<field>_id`; the
    // name column is declared, keyed by the id column, no `[id, name]` path.
    const partner = (tool.piiFields ?? []).find((f) => f.path === '[].partner_id');
    assert.equal(partner?.idPath, '[].partner_id_id');
    assert.equal((tool.piiFields ?? []).some((f) => /\[\d\]$/.test(f.path)), false);
    // ADR 0429: the note text is not declared, so the administrator's
    // `non_personal_fields` entry can clear it; nothing else named `body`.
    assert.equal((tool.piiFields ?? []).some((f) => f.path.includes('body')), false);
    assert.match(tool.spec.description, /crm scope/);
  });

  it('schema without the CRM connection lists no CRM-only model', () => {
    const svc = createOdooSchemaService({ client: stubClient(() => ({})), entityRefBus: newBus(), accountingFilter: NO_ACCOUNTING_FILTER, genericReadEnabled: false });
    const models = svc.listModels().map((m) => m.model);
    assert.ok(!models.includes('crm.lead'));
    assert.ok(!models.includes('res.users'));
  });

  it('schema with the CRM connection lists each model once and describes CRM models over it', async () => {
    const mainCalls: Call[] = [];
    const crmCalls: Call[] = [];
    const svc = createOdooSchemaService({
      client: stubClient(() => ({ name: { type: 'char' } }), mainCalls),
      entityRefBus: newBus(), accountingFilter: NO_ACCOUNTING_FILTER,
      genericReadEnabled: true,
      crm: { client: stubClient(() => ({ name: { type: 'char' } }), crmCalls), entityRefBus: newBus(), accountingFilter: NO_ACCOUNTING_FILTER },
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
    (createOdooExecuteTool(scope, { client: stubClient(() => []), entityRefBus: newBus(), accountingFilter: NO_ACCOUNTING_FILTER }).piiFields ?? []).map(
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
        { client: stubClient(() => [], calls), entityRefBus: newBus(), accountingFilter: NO_ACCOUNTING_FILTER },
      );
      assert.equal(outcome.ok, false, field);
      if (!outcome.ok) assert.equal(outcome.error.kind, 'hr_red_line_field');
      assert.equal(calls.length, 0);
    }
    const outcome = await executeOdoo(
      { scope: 'hr', model: 'hr.employee', method: 'read', positionalArgs: [[1]], kwargs: {} },
      { client: stubClient(() => [{ id: 1, name: 'Max', pin: '4711', barcode: '0815' }]), entityRefBus: newBus(), accountingFilter: NO_ACCOUNTING_FILTER },
    );
    assert.equal(outcome.ok, true);
    if (outcome.ok) assert.deepEqual(outcome.result, [{ id: 1, name: 'Max' }]);
  });
});
